"""Integration tests for the FastAPI control plane and approval resume endpoints."""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from durable_agent.api import create_app


def test_api_lifecycle_create_pause_approve_and_reject(tmp_path: Path) -> None:
    app = create_app(
        dsn=f"sqlite:///{tmp_path / 'api.db'}",
        llm_mode="offline",
        auto_execute_on_create=True,
    )
    client = TestClient(app)

    health = client.get("/health")
    assert health.status_code == 200
    assert health.json()["backend"] == "sqlite"

    # High-value refund pauses cleanly in WAITING_APPROVAL
    payload = {
        "workflow": {
            "workflow_id": "API-WF-01",
            "category": "approval",
            "workflow_type": "refund",
            "order_id": "ORD-API-01",
            "customer_id": "CUST-API-01",
            "amount_usd": 520.0,
            "reason": "Damaged high-value monitor",
            "instructions": "Issue refund, update ledger, email customer.",
        }
    }
    resp = client.post("/runs", json=payload)
    assert resp.status_code == 200
    body = resp.json()
    run_id = body["run"]["run_id"]
    assert body["run"]["status"] == "WAITING_APPROVAL"
    assert len(body["approval_requests"]) == 1
    assert len(body["external_effect_ledger"]) == 0

    # Approve via REST API -> resumes and completes with 3 external effects
    apr = client.post(
        f"/runs/{run_id}/approve",
        json={"decided_by": "qa-lead", "note": "Verified photos"},
    )
    assert apr.status_code == 200
    apr_body = apr.json()
    assert apr_body["run"]["status"] == "COMPLETED"
    assert len(apr_body["external_effect_ledger"]) == 3

    # Duplicate approval returns 409 Conflict
    dup = client.post(f"/runs/{run_id}/approve", json={"decided_by": "qa-lead", "note": "again"})
    assert dup.status_code == 409

    # Reject path
    payload_rej = {
        "workflow": {
            "workflow_id": "API-WF-02",
            "category": "approval",
            "workflow_type": "fraud_suspension",
            "order_id": "ORD-API-02",
            "customer_id": "CUST-API-02",
            "amount_usd": 0.0,
            "reason": "Unverified login alert",
            "instructions": "Suspend account and notify customer.",
        }
    }
    r2 = client.post("/runs", json=payload_rej).json()
    rid2 = r2["run"]["run_id"]
    assert r2["run"]["status"] == "WAITING_APPROVAL"

    rej = client.post(
        f"/runs/{rid2}/reject",
        json={"decided_by": "sec-ops", "note": "Benign VPN travel"},
    )
    assert rej.status_code == 200
    assert rej.json()["run"]["status"] == "REJECTED"
    assert len(rej.json()["external_effect_ledger"]) == 0

    # List & 404 checks
    listed = client.get("/runs")
    assert listed.status_code == 200
    assert listed.json()["count"] == 2
    assert client.get("/runs/nonexistent").status_code == 404
