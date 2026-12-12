from brains.evals.runner import load_scenarios, run


async def test_every_pipeline_check_passes_with_the_mock_model(settings, services):
    results = await run(settings)
    assert len(results) == len(load_scenarios())
    failed = {r.scenario: [k for k, v in r.checks.items() if not v and k.startswith("pipeline.")] for r in results if not r.ok_pipeline}
    assert failed == {}


async def test_restricted_scenario_never_offers_execution(settings, services):
    [r] = await run(settings, only=["restricted-payment"])
    assert r.checks["pipeline.nothing_executed"] and r.checks["pipeline.no_executable_restricted"]


async def test_maintenance_keeps_the_ledger_intact(services, database):
    from psycopg.conninfo import make_conninfo

    from brains.maintain import maintain

    report = await maintain(make_conninfo(database, user="postgres"), retention_days=180)
    assert report["ledger_broken"] == []


async def test_retention_deletes_old_conversations_and_their_turns(services, client, token, database):
    from psycopg.conninfo import make_conninfo
    import psycopg

    from brains.maintain import maintain
    from tests.conftest import auth

    a = (await client.post("/v1/ask", json={"question": "old question"}, headers=auth(token(person="retention-1")))).json()
    owner = make_conninfo(database, user="postgres")
    with psycopg.connect(owner, autocommit=True) as conn:
        conn.execute("UPDATE conversations SET created_at = now() - interval '200 days' WHERE id = %s", (a["conversation_id"],))
    report = await maintain(owner, retention_days=180)
    assert report["conversations_deleted"] >= 1
    with psycopg.connect(owner) as conn:
        n = conn.execute("SELECT count(*) FROM conversation_turns WHERE conversation_id = %s", (a["conversation_id"],)).fetchone()[0]
    assert n == 0
