"""Smoke gating: a missing contract, any invalid record or any unpinned revision must give a non-zero exit.

Stub models only. The smoke CLI has no stub switch, so these stubs report the pinned checkpoint SHAs; a
separate test keeps the "stub-" revisions and proves the strict smoke path rejects them.
"""
import inspect
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

from qui49_forecast import adapters as A
from qui49_forecast import contract, smoke
from qui49_forecast.tests.test_adapters import StubChronos, StubTimesFM, make_rows

CONTRACT = "qui49_forecast.contract"


class PinnedTimesFM(StubTimesFM):
    revision = A.TIMESFM_REVISION


class PinnedChronos(StubChronos):
    revision = A.CHRONOS_REVISION


PINNED = {A.TIMESFM_MODEL: PinnedTimesFM, A.CHRONOS_MODEL: PinnedChronos}
UNPINNED = {A.TIMESFM_MODEL: StubTimesFM, A.CHRONOS_MODEL: StubChronos}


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
        self.addCleanup(self.tmp.cleanup)

    def run_smoke(self, contract_module, *extra, backends=PINNED):
        with mock.patch.object(A, "load_backend", side_effect=lambda m: backends[m]), \
                mock.patch.dict(sys.modules, {CONTRACT: contract_module}), mock.patch("builtins.print"):
            return smoke.main([str(self.dataset), "--origins", "1", "--code-sha", "c" * 40,
                               "--out", str(self.dir / "out"), *extra])

    def summary(self):
        return json.loads((self.dir / "out" / "smoke_summary.json").read_text())

    def test_real_contract_strict_passes_pinned_records(self):
        self.assertEqual(self.run_smoke(contract), 0)
        s = self.summary()
        self.assertEqual((s["contract"], s["invalid_records"], s["records"]), ("validated", [], 8))

    def test_stub_revisions_always_rejected(self):
        self.assertEqual(self.run_smoke(contract, backends=UNPINNED), 1)
        self.assertEqual(len(self.summary()["invalid_records"]), 8)

    def test_unpinned_sha_rejected_even_if_contract_accepts(self):
        class OtherSha(PinnedChronos):
            revision = "0" * 40
        backends = {A.TIMESFM_MODEL: PinnedTimesFM, A.CHRONOS_MODEL: OtherSha}
        self.assertEqual(self.run_smoke(contract, backends=backends), 1)
        errors = [r["error"] for r in self.summary()["invalid_records"]]
        self.assertEqual(len(errors), 4)
        self.assertTrue(all("pinned checkpoint revision" in e for e in errors))

    def test_missing_contract_always_exits_non_zero(self):
        # sys.modules[name] = None makes the import raise ImportError; there is no flag to opt out of it
        with self.assertRaises(SystemExit) as cm:
            self.run_smoke(None)
        self.assertNotIn(cm.exception.code, (0, None))
        self.assertFalse((self.dir / "out").exists())  # fails before any model runs or record is written

    def test_require_contract_flag_no_longer_exists(self):
        with mock.patch("sys.stderr"), self.assertRaises(SystemExit) as cm:
            smoke.main([str(self.dataset), "--code-sha", "c" * 40, "--out", str(self.dir / "o"), "--require-contract"])
        self.assertEqual(cm.exception.code, 2)

    def test_one_invalid_record_fails_the_smoke(self):
        def validate(r, **kw):
            if r["model"] == A.CHRONOS_MODEL and r["variant"] == "covariates" and r["horizon_steps"] == 8:
                raise ValueError("bad quantiles")
        self.assertEqual(self.run_smoke(_contract(validate)), 1)
        s = self.summary()
        self.assertEqual(len(s["invalid_records"]), 1)
        self.assertIn("bad quantiles", s["invalid_records"][0]["error"])

    def test_smoke_cli_has_no_stub_switch(self):
        for flag in ("--allow-stub-revisions", "--allow-test-stub", "--allow-stub"):
            with self.subTest(flag=flag), mock.patch("sys.stderr"), self.assertRaises(SystemExit) as cm:
                smoke.main([str(self.dataset), "--code-sha", "c" * 40, "--out", str(self.dir / "o"), flag])
            self.assertEqual(cm.exception.code, 2)  # argparse: unrecognized argument
        src = inspect.getsource(smoke)
        self.assertNotIn("allow_test_stub", src)
        self.assertNotIn("allow_stub", src)


if __name__ == "__main__":
    unittest.main()
