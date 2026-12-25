"""Exercise the installed Windows Desktop with a disposable home and loopback model."""

import json
import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path
from playwright.sync_api import sync_playwright
from capabilities import PACKAGE, prepare, exercise
import config
from host import Host
from model import ModelServer


def main(prepare=prepare, exercise=exercise, instrumented=True):
    exe = (
        Path(os.environ["LOCALAPPDATA"])
        / "Programs/DeepSeek Harness/DeepSeek Harness.exe"
    )
    out = Path(tempfile.mkdtemp(prefix="writing-desktop-probe-"))
    print(out, flush=True)
    model = ModelServer()
    host = Host(out / "host", model.base_url, config.load())
    proc = None
    try:
        prepare(host)
        desktop = host.profile.parent / "desktop"
        (desktop / "node_modules").mkdir(parents=True)
        shutil.copytree(
            host.profile / "node_modules" / PACKAGE,
            desktop / "node_modules" / PACKAGE,
        )
        shutil.copy(host.profile / "cordis.patch.yml", desktop / "cordis.patch.yml")
        (desktop / "cordis.yml").write_text("[]")
        cfg = json.loads((host.profile / "package.json").read_text())
        cfg["dsh"]["profile"]["bundles"].insert(2, "@deepseek-ai/dsh-desktop-host")
        (desktop / "package.json").write_text(json.dumps(cfg))
        env = host.environment()
        env.update(
            DEEPSEEK_API_KEY="tt-local",
            DSH_DESKTOP_DIAGNOSTIC_FILE=str(out / "diag.log"),
            HTTP_PROXY="http://127.0.0.1:1",
            HTTPS_PROXY="http://127.0.0.1:1",
            NO_PROXY="localhost,127.0.0.1",
        )
        data = out / "user-data"
        startup = subprocess.STARTUPINFO()
        startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        startup.wShowWindow = 0
        with open(os.devnull, "w") as log:
            proc = subprocess.Popen(
                [
                    str(exe),
                    "--user-data-dir=" + str(data),
                    "--remote-debugging-port=0",
                    "--remote-debugging-address=127.0.0.1",
                    "--proxy-server=http://127.0.0.1:1",
                    "--lang=zh-CN",
                ],
                cwd=host.work,
                env=env,
                startupinfo=startup,
                stdout=log,
                stderr=log,
            )
            port_file = data / "DevToolsActivePort"
            for _ in range(100):
                if port_file.exists() or proc.poll() is not None:
                    break
                time.sleep(0.2)
            assert port_file.exists(), proc.poll()
            with sync_playwright() as pw:
                browser = pw.chromium.connect_over_cdp(
                    "http://127.0.0.1:" + port_file.read_text().splitlines()[0]
                )
                ctx = browser.contexts[0]
                evidence = {
                    "mocked": True,
                    "instrumented": instrumented,
                    "host": "Desktop",
                    "errors": [],
                }
                for n in range(50):
                    if not ctx.pages:
                        time.sleep(0.5)
                        continue
                    p = ctx.pages[-1]
                    p.wait_for_timeout(500)
                    if (
                        not instrumented and p.locator("[contenteditable=true]").count()
                    ) or p.get_by_text("Probe", exact=True).count():
                        break
                p.set_viewport_size({"width": 1920, "height": 1000})
                p.on("pageerror", lambda e: evidence["errors"].append(str(e)[:180]))
                try:
                    exercise(p, host, model, out, evidence)
                except Exception:
                    print(
                        p.locator("body").inner_text()[-400:],
                        evidence["errors"],
                        flush=True,
                    )
                    p.screenshot(path=out / "failed.png")
                    raise
                finally:
                    (out / "result.json").write_text(
                        json.dumps(evidence, ensure_ascii=False, indent=2), "utf8"
                    )
    finally:
        if proc and proc.poll() is None:
            subprocess.run(
                ["taskkill", "/T", "/F", "/PID", str(proc.pid)], capture_output=True
            )
        model.close()


if __name__ == "__main__":
    import sys

    if "--editor" in sys.argv:
        import multidoc

        main(multidoc.prepare, multidoc.exercise, False)
    else:
        main()
