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
