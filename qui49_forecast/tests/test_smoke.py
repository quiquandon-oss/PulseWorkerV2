"""Smoke gating: a missing contract or any invalid record must give a non-zero exit (stub models only)."""
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

from qui49_forecast import adapters as A
from qui49_forecast import smoke
from qui49_forecast.tests.test_adapters import StubChronos, StubTimesFM, make_rows

CONTRACT = "qui49_forecast.contract"


def _contract(validate):
    m = types.ModuleType(CONTRACT)
    m.validate_forecast_record = validate
    return m


class SmokeContractGateTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.dataset = self.dir / "dataset_3h.jsonl"
        self.dataset.write_text("".join(json.dumps(r) + "\n" for r in make_rows()))
        stubs = {A.TIMESFM_MODEL: StubTimesFM, A.CHRONOS_MODEL: StubChronos}
        p = mock.patch.object(A, "load_backend", side_effect=lambda m: stubs[m])
        p.start()
        self.addCleanup(p.stop)
        self.addCleanup(self.tmp.cleanup)

    def run_smoke(self, contract_module, *extra):
        with mock.patch.dict(sys.modules, {CONTRACT: contract_module}), mock.patch("builtins.print"):
            return smoke.main([str(self.dataset), "--origins", "1", "--code-sha", "c" * 40,
                               "--out", str(self.dir / "out"), "--allow-stub-revisions", *extra])

    def summary(self):
        return json.loads((self.dir / "out" / "smoke_summary.json").read_text())

    def test_stub_revision_rejected_without_test_flag(self):
        with mock.patch.dict(sys.modules, {CONTRACT: _contract(lambda r, **kw: None)}), mock.patch("builtins.print"):
            code = smoke.main([str(self.dataset), "--origins", "1", "--code-sha", "c" * 40,
                               "--out", str(self.dir / "out"), "--require-contract"])
        self.assertEqual(code, 1)
        self.assertEqual(len(self.summary()["invalid_records"]), 8)

    def test_real_contract_accepts_stub_records(self):
        from qui49_forecast import contract
        self.assertEqual(self.run_smoke(contract, "--require-contract"), 0)

    def test_missing_contract_with_require_flag_exits_non_zero(self):
        # sys.modules[name] = None makes the import raise ImportError
        with self.assertRaises(SystemExit) as cm:
            self.run_smoke(None, "--require-contract")
        self.assertNotIn(cm.exception.code, (0, None))

    def test_valid_records_pass(self):
        self.assertEqual(self.run_smoke(_contract(lambda r, **kw: None), "--require-contract"), 0)
        s = self.summary()
        self.assertEqual((s["contract"], s["invalid_records"], s["records"]), ("validated", [], 8))

    def test_one_invalid_record_fails_the_smoke(self):
        def validate(r, **kw):
            if r["model"] == A.CHRONOS_MODEL and r["variant"] == "covariates" and r["horizon_steps"] == 8:
                raise ValueError("bad quantiles")
        self.assertEqual(self.run_smoke(_contract(validate), "--require-contract"), 1)
        s = self.summary()
        self.assertEqual(len(s["invalid_records"]), 1)
        self.assertIn("bad quantiles", s["invalid_records"][0]["error"])


if __name__ == "__main__":
    unittest.main()
