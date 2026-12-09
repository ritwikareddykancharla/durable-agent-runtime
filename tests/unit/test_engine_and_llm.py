"""Unit tests for DurableAgentEngine replay semantics and HFRouterClient retry/parsing."""

from __future__ import annotations

import json
from pathlib import Path

import httpx

from durable_agent.approvals import approve_run, reject_run
from durable_agent.engine import DurableAgentEngine
from durable_agent.llm import HFRouterClient, OfflineDeterministicLLM, extract_json_object
from durable_agent.models import RunStatus, WorkflowInput
from durable_agent.store import DurableStateStore


def test_extract_json_object_handles_fenced_and_raw() -> None:
    fenced = 'Here is the plan:\n```json\n{"summary": "ok", "actions": []}\n```'
    assert extract_json_object(fenced)["summary"] == "ok"
    raw = 'prefix {"a": 1, "b": "two"} suffix'
    assert extract_json_object(raw) == {"a": 1, "b": "two"}


def test_hf_router_client_retries_429_and_parses_plan() -> None:
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        if calls["n"] == 1:
            return httpx.Response(429, json={"error": "rate_limited"})
        body = {
            "choices": [
                {
                    "message": {
                        "content": json.dumps(
                            {
                                "summary": "Reserve and notify",
                                "risk_level": "low",
                                "actions": [
                                    {
                                        "tool_name": "reserve_inventory",
                                        "args": {
                                            "order_id": "ORD-9",
                                            "sku": "SKU-9",
                                            "quantity": 2,
                                            "warehouse": "WH-WEST",
                                        },
                                        "rationale": "Hold stock",
                                    }
                                ],
                            }
                        )
                    }
                }
            ],
            "usage": {"prompt_tokens": 120, "completion_tokens": 55, "cost": 0.00008},
        }
        return httpx.Response(200, json=body)

    client = HFRouterClient(
        model="Qwen/Qwen2.5-72B-Instruct",
        api_key="test-token-not-real",
        transport=httpx.MockTransport(handler),
    )
    wf = WorkflowInput(
        workflow_id="WF-HF-MOCK",
        workflow_type="fulfillment",
        order_id="ORD-9",
        customer_id="CUST-9",
        sku="SKU-9",
        quantity=2,
        warehouse="WH-WEST",
        amount_usd=80.0,
        reason="Reserve stock",
        instructions="Reserve inventory",
    )
    res = client.plan_workflow(wf)
    assert calls["n"] == 2
    assert res.tokens_in == 120
    assert res.tokens_out == 55
    assert len(res.parsed.actions) == 1
    assert res.parsed.actions[0].tool_name == "reserve_inventory"


def test_engine_approval_pause_approve_and_reject_paths(tmp_path: Path) -> None:
    store = DurableStateStore(f"sqlite:///{tmp_path / 'eng.db'}")
    llm = OfflineDeterministicLLM()
    engine = DurableAgentEngine(store, llm)

    # 1. Approval -> Approved path
    wf_ok = WorkflowInput(
        workflow_id="WF-APR-OK",
        category="approval",
        workflow_type="refund",
        order_id="ORD-701",
        customer_id="CUST-701",
        amount_usd=420.0,
        reason="High-value defective shipment",
        instructions="Refund order, post ledger, email customer.",
    )
    r1 = store.create_run(wf_ok)
    paused = engine.execute_run(r1.run_id)
    assert paused.status == RunStatus.WAITING_APPROVAL
    assert len(store.list_external_effects(r1.run_id)) == 0
    assert llm.plan_calls == 1

    approve_run(store, r1.run_id, decided_by="lead", note="Verified")
    done = engine.execute_run(r1.run_id)
    assert done.status == RunStatus.COMPLETED
    # Step 0 plan was replayed, NOT re-called!
    assert llm.plan_calls == 1
    assert llm.summary_calls == 1
    assert len(store.list_external_effects(r1.run_id)) == 3

    # 2. Approval -> Rejected path executes ZERO downstream external effects
    wf_rej = WorkflowInput(
        workflow_id="WF-APR-REJ",
        category="approval",
        workflow_type="fraud_suspension",
        order_id="ORD-702",
        customer_id="CUST-702",
        amount_usd=0.0,
        reason="Potential false positive fraud flag",
        instructions="Suspend account and notify customer.",
    )
    r2 = store.create_run(wf_rej)
    paused2 = engine.execute_run(r2.run_id)
    assert paused2.status == RunStatus.WAITING_APPROVAL

    reject_run(store, r2.run_id, decided_by="fraud-ops", note="False positive")
    halted = engine.execute_run(r2.run_id)
    assert halted.status == RunStatus.REJECTED
    assert len(store.list_external_effects(r2.run_id)) == 0
