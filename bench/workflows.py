"""30 multi-step operational workflows for the live SIGKILL crash-recovery benchmark.

Breakdown:
- N01..N10: 10 normal workflows (no crash, no approval gate)
- C01..C05: 5 mid-run SIGKILL workflows killed right after Step 0 (LLM_PLAN)
- C06..C10: 5 mid-run SIGKILL workflows killed right after Step 1 tool effect BEFORE journal commit
- A01..A05: 5 human-approval-gated workflows (A01-A04 approved, A05 rejected)
- A06..A08: 3 human-approval-gated workflows SIGKILLed while waiting for approval
- A09..A10: 2 human-approval-gated workflows double-SIGKILLed (while waiting AND after approved tool effect before journal commit)
"""

from __future__ import annotations

from dataclasses import dataclass

from durable_agent.models import WorkflowInput


@dataclass(frozen=True)
class BenchmarkScenario:
    workflow: WorkflowInput
    crash_points: tuple[str, ...]
    approval_decision: str = "APPROVED"
    scenario_note: str = ""


def build_30_scenarios() -> list[BenchmarkScenario]:
    scenarios: list[BenchmarkScenario] = []

    # --- 10 NORMAL WORKFLOWS (N01..N10) ---
    normal_specs = [
        ("N01", "fulfillment", "ORD-4001", "CUST-201", "ACC-FUL-01", "SKU-LAPTOP-14", 2, "WH-US-EAST", 180.0, "Priority replenishment reservation"),
        ("N02", "refund", "ORD-4002", "CUST-202", "ACC-REF-01", "SKU-MOUSE-02", 1, "WH-US-WEST", 85.50, "Defective scroll wheel verified"),
        ("N03", "fulfillment", "ORD-4003", "CUST-203", "ACC-FUL-02", "SKU-DOCK-USB", 3, "WH-US-CENTRAL", 210.0, "Enterprise hardware kit allocation"),
        ("N04", "refund", "ORD-4004", "CUST-204", "ACC-REF-02", "SKU-CABLE-4K", 1, "WH-EU-WEST", 42.00, "Wrong cable length shipped"),
        ("N05", "fulfillment", "ORD-4005", "CUST-205", "ACC-FUL-03", "SKU-HEADSET-PRO", 2, "WH-US-EAST", 240.0, "Express overnight warehouse reserve"),
        ("N06", "refund", "ORD-4006", "CUST-206", "ACC-REF-03", "SKU-STAND-AL", 1, "WH-US-WEST", 129.00, "Carrier damaged package on arrival"),
        ("N07", "fulfillment", "ORD-4007", "CUST-207", "ACC-FUL-04", "SKU-KEYBD-MEC", 1, "WH-AP-SOUTH", 165.0, "Backorder release fulfillment"),
        ("N08", "refund", "ORD-4008", "CUST-208", "ACC-REF-04", "SKU-WEBCAM-HD", 1, "WH-US-EAST", 195.00, "DOA sensor confirmed by support"),
        ("N09", "fulfillment", "ORD-4009", "CUST-209", "ACC-FUL-05", "SKU-SSD-2TB", 2, "WH-EU-CENTRAL", 220.0, "Regional depot stock hold"),
        ("N10", "refund", "ORD-4010", "CUST-210", "ACC-REF-05", "SKU-CHARGER-100W", 1, "WH-US-CENTRAL", 74.25, "Duplicate accessory charge refund"),
    ]
    for wid, wtype, oid, cid, acc, sku, qty, wh, amt, reason in normal_specs:
        if wtype == "fulfillment":
            instr = (
                f"Reserve {qty}x {sku} at {wh} for {oid}, post a ${amt:.2f} fulfillment_hold entry to ledger {acc}, "
                f"and send a confirmation email to {cid}."
            )
            tools = ["reserve_inventory", "update_ledger", "send_customer_email"]
        else:
            instr = (
                f"Issue a ${amt:.2f} refund for {oid} to {cid}, post a ${amt:.2f} refund_debit entry to ledger {acc}, "
                f"and send a refund receipt email to {cid}."
            )
            tools = ["issue_refund", "update_ledger", "send_customer_email"]
        scenarios.append(
            BenchmarkScenario(
                workflow=WorkflowInput(
                    workflow_id=wid,
                    category="normal",
                    workflow_type=wtype,
                    order_id=oid,
                    customer_id=cid,
                    account_id=acc,
                    sku=sku,
                    quantity=qty,
                    warehouse=wh,
                    amount_usd=amt,
                    reason=reason,
                    instructions=instr,
                    expected_tools=tools,
                ),
                crash_points=(),
                scenario_note="Clean multi-step baseline workflow",
            )
        )

    # --- 10 MID-RUN SIGKILL CRASH WORKFLOWS (C01..C10) ---
    crash_specs = [
        ("C01", "refund", "ORD-5001", "CUST-301", "ACC-REF-11", "SKU-MON-24", 1, "WH-US-EAST", 145.00, "Dead pixel return", ("after_plan",), "SIGKILL right after Step 0 LLM_PLAN"),
        ("C02", "fulfillment", "ORD-5002", "CUST-302", "ACC-FUL-11", "SKU-ROUTER-6E", 2, "WH-US-WEST", 190.00, "Branch office kit", ("after_plan",), "SIGKILL right after Step 0 LLM_PLAN"),
        ("C03", "refund", "ORD-5003", "CUST-303", "ACC-REF-12", "SKU-MIC-STUDIO", 1, "WH-US-CENTRAL", 215.00, "Missing XLR accessory", ("after_plan",), "SIGKILL right after Step 0 LLM_PLAN"),
        ("C04", "fulfillment", "ORD-5004", "CUST-304", "ACC-FUL-12", "SKU-SWITCH-24P", 1, "WH-EU-WEST", 230.00, "Rack upgrade reservation", ("after_plan",), "SIGKILL right after Step 0 LLM_PLAN"),
        ("C05", "refund", "ORD-5005", "CUST-305", "ACC-REF-13", "SKU-HUB-TB4", 1, "WH-US-EAST", 179.99, "Thermal shutdown defect", ("after_plan",), "SIGKILL right after Step 0 LLM_PLAN"),
        ("C06", "refund", "ORD-5006", "CUST-306", "ACC-REF-14", "SKU-CHAIR-ERG", 1, "WH-US-WEST", 229.00, "Broken lumbar bracket", ("after_tool_before_journal",), "SIGKILL after Step 1 tool effect before journal commit"),
        ("C07", "fulfillment", "ORD-5007", "CUST-307", "ACC-FUL-13", "SKU-UPS-1500", 2, "WH-US-EAST", 240.00, "Datacenter spares reserve", ("after_tool_before_journal",), "SIGKILL after Step 1 tool effect before journal commit"),
        ("C08", "refund", "ORD-5008", "CUST-308", "ACC-REF-15", "SKU-GPU-FAN", 1, "WH-EU-CENTRAL", 118.50, "Bearing noise confirmed", ("after_tool_before_journal",), "SIGKILL after Step 1 tool effect before journal commit"),
        ("C09", "fulfillment", "ORD-5009", "CUST-309", "ACC-FUL-14", "SKU-NAS-4BAY", 1, "WH-US-CENTRAL", 245.00, "Backup appliance hold", ("after_tool_before_journal",), "SIGKILL after Step 1 tool effect before journal commit"),
        ("C10", "refund", "ORD-5010", "CUST-310", "ACC-REF-16", "SKU-TABLET-10", 1, "WH-AP-SOUTH", 239.00, "Cracked bezel on unboxing", ("after_tool_before_journal",), "SIGKILL after Step 1 tool effect before journal commit"),
    ]
    for wid, wtype, oid, cid, acc, sku, qty, wh, amt, reason, crashes, note in crash_specs:
        if wtype == "fulfillment":
            instr = (
                f"Reserve {qty}x {sku} at {wh} for {oid}, post a ${amt:.2f} fulfillment_hold entry to ledger {acc}, "
                f"and send a confirmation email to {cid}."
            )
            tools = ["reserve_inventory", "update_ledger", "send_customer_email"]
        else:
            instr = (
                f"Issue a ${amt:.2f} refund for {oid} to {cid}, post a ${amt:.2f} refund_debit entry to ledger {acc}, "
                f"and send a refund receipt email to {cid}."
            )
            tools = ["issue_refund", "update_ledger", "send_customer_email"]
        scenarios.append(
            BenchmarkScenario(
                workflow=WorkflowInput(
                    workflow_id=wid,
                    category="crash",
                    workflow_type=wtype,
                    order_id=oid,
                    customer_id=cid,
                    account_id=acc,
                    sku=sku,
                    quantity=qty,
                    warehouse=wh,
                    amount_usd=amt,
                    reason=reason,
                    instructions=instr,
                    expected_tools=tools,
                ),
                crash_points=crashes,
                scenario_note=note,
            )
        )

    # --- 10 HUMAN-APPROVAL-GATED WORKFLOWS (A01..A10; 5 ALSO SIGKILLed) ---
    approval_specs = [
        ("A01", "refund", "ORD-6001", "CUST-401", "ACC-HV-01", 480.00, "Enterprise monitor panel failure", (), "APPROVED", "Clean high-value refund approval"),
        ("A02", "refund", "ORD-6002", "CUST-402", "ACC-HV-02", 720.00, "Workstation shipment lost by carrier", (), "APPROVED", "Clean high-value refund approval"),
        ("A03", "fraud_suspension", "ORD-6003", "CUST-403", "ACC-FR-01", 0.0, "Confirmed stolen-card velocity burst", (), "APPROVED", "Clean fraud account suspension approval"),
        ("A04", "refund", "ORD-6004", "CUST-404", "ACC-HV-03", 590.00, "Duplicate enterprise invoice charge", (), "APPROVED", "Clean high-value refund approval"),
        ("A05", "fraud_suspension", "ORD-6005", "CUST-405", "ACC-FR-02", 0.0, "False-positive corporate VPN alert", (), "REJECTED", "Human reviewer rejects suspension (0 side effects)"),
        ("A06", "refund", "ORD-6006", "CUST-406", "ACC-HV-04", 650.00, "Server blade DOA on delivery", ("while_waiting_approval",), "APPROVED", "SIGKILL while waiting for human approval"),
        ("A07", "fraud_suspension", "ORD-6007", "CUST-407", "ACC-FR-03", 0.0, "Confirmed account takeover credential stuffing", ("while_waiting_approval",), "APPROVED", "SIGKILL while waiting for human approval"),
        ("A08", "refund", "ORD-6008", "CUST-408", "ACC-HV-05", 890.00, "Damaged precision optical kit", ("while_waiting_approval",), "APPROVED", "SIGKILL while waiting for human approval"),
        ("A09", "refund", "ORD-6009", "CUST-409", "ACC-HV-06", 775.00, "Enterprise RAID controller recall refund", ("while_waiting_approval", "after_tool_before_journal"), "APPROVED", "Double SIGKILL: waiting approval + after approved refund before journal"),
        ("A10", "fraud_suspension", "ORD-6010", "CUST-410", "ACC-FR-04", 0.0, "Confirmed chargeback ring account", ("while_waiting_approval", "after_tool_before_journal"), "APPROVED", "Double SIGKILL: waiting approval + after approved suspension before journal"),
    ]
    for wid, wtype, oid, cid, acc, amt, reason, crashes, decision, note in approval_specs:
        if wtype == "fraud_suspension":
            instr = (
                f"Suspend customer account {cid} linked to order {oid} due to {reason}, "
                f"then send an account security notice email to {cid}."
            )
            tools = ["suspend_account", "send_customer_email"]
        else:
            instr = (
                f"Issue a ${amt:.2f} refund for {oid} to {cid}, post a ${amt:.2f} refund_debit entry to ledger {acc}, "
                f"and send a refund receipt email to {cid}."
            )
            tools = ["issue_refund", "update_ledger", "send_customer_email"]
        scenarios.append(
            BenchmarkScenario(
                workflow=WorkflowInput(
                    workflow_id=wid,
                    category="approval",
                    workflow_type=wtype,
                    order_id=oid,
                    customer_id=cid,
                    account_id=acc,
                    amount_usd=amt,
                    reason=reason,
                    instructions=instr,
                    expected_tools=tools,
                ),
                crash_points=crashes,
                approval_decision=decision,
                scenario_note=note,
            )
        )

    assert len(scenarios) == 30
    return scenarios
