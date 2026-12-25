"""Phase 1: instrument only a disposable installed package. No user profile or external model."""

import os
import json
import re
import subprocess
import tempfile
from pathlib import Path

from playwright.sync_api import sync_playwright
from host import Host, KIT, ROOT
import config
import runtime
from run import Session
from model import ModelServer


PACKAGE = json.loads((ROOT / "package.json").read_text("utf8"))["name"]


def prepare(host):
    host.prepare()
    package = host.profile / "node_modules" / PACKAGE
    for name in ("bundle.js", "index.mjs"):
        (package / name).chmod(0o644)
    build = """process.stdout.write(require('esbuild').buildSync({entryPoints:['../tests/host/probe-client.js'],
               bundle:true, define:{WRITING_PROBE_PACKAGE:JSON.stringify(process.argv[1])}, nodePaths:['./node_modules'], write:false,format:'iife'}).outputFiles[0].contents)"""
    build_result = subprocess.run(
        [str(runtime.node_bin(host.cfg)), "-e", build, PACKAGE],
        stdout=subprocess.PIPE,
        cwd=ROOT / "markdown",
        env=host.environment(),
        check=True,
    )
    (package / "bundle.js").write_bytes(build_result.stdout)
    entry = package / "index.mjs"
    code = entry.read_text("utf8")
    marker = (
        "try{return JSON.stringify(await this.books.request(this.authorize(body)))}"
    )
    assert code.count(marker) == 1
    entry.write_text(
        "import {appendFileSync} from 'node:fs'\n"
        + (KIT / "probe-move.mjs").read_text("utf8")
        + "\n"
        + code.replace(
            "apply(this.ctx,this.books)",
            """apply(this.ctx,this.books)
    this.ctx.on('session/event',(_,e)=>{
      if(e.type!=='user/message')return
      const msg=e.data, src=msg?.source
      if(!/probe-note|probe-followup/.test(JSON.stringify(msg?.content)))return
      appendFileSync(process.env.DSH_HOME+'/probe.jsonl',JSON.stringify({
        id:src?.rpcId,fields:Object.keys(msg??{}),source:Object.keys(src??{}),hasRpcId:!!src?.rpcId,
        quote:JSON.stringify(msg).includes('SOURCE B/story.md'),queued:JSON.stringify(msg).includes('probe-followup')
      })+'\\n')
    })""",
        ).replace(
            marker,
            """try{
      const a=this.authorize(body)
      if(a.action==='probeMove')return JSON.stringify(await probeMove(this.ctx,a.sessionId))
      return JSON.stringify(await this.books.request(a))
    }""",
        ),
        "utf8",
    )
    for name, body in [
        ("A/story.md", "alpha"),
        ("B/story.md", "beta"),
        ("locked.txt", "hold"),
        ("taken.txt", "keep"),
        ("C.md", "gamma"),
    ]:
        f = host.work / name
        f.parent.mkdir(exist_ok=True)
        f.write_text(body, "utf8")
    (host.work / "guarded.txt").write_bytes(b"\xef\xbb\xbfOne\r\nTwo\r\n")
    (host.work / "move.txt").write_bytes(b"\xef\xbb\xbfOne\r\nTwo\r\n")


def exercise(p, host, model, out, evidence):
    if evidence["host"] == "Web":
        Session({}, out, host.cfg)._open(p, host)
    evidence["package"] = PACKAGE
    p.set_default_timeout(30000)

    def click(label):
        p.get_by_role("button", name=label, exact=True).first.click()

    def wait(text):
        p.get_by_text(text, exact=True).first.wait_for()

    def tabs():
        return p.locator("[data-probe]").evaluate_all(
            "els=>els.map(e=>({...e.dataset}))"
        )

    click("Probe")
    search = p.get_by_role("textbox", name="Filter")
    search.fill("none")
    assert not p.get_by_text("A/story.md", exact=True).count()
    search.fill("A/")
    click("A/story.md")
    wait("alpha")
    # A Windows read handle denies deletion while allowing the destination write.
    with (host.work / "locked.txt").open("rb"):
        click("Move")
        p.wait_for_function("window.writingProbe.move")
    evidence["move"] = p.evaluate("writingProbe.move")
    evidence["bomPreserved"] = (
        (host.work / "moved.txt").read_bytes().startswith(b"\xef\xbb\xbf")
    )
    evidence["guarded"] = (
        host.work / "safe.txt"
    ).read_bytes() == b"\xef\xbb\xbfOne\r\nTwo\r\n"
    assert (host.work / "second.txt").read_bytes() == b"hold"
    if os.name == "nt":
        assert (
            evidence["move"]["locked"]["deleted"] is False
            and (host.work / "locked.txt").read_bytes() == b"hold"
        )
    assert evidence["guarded"] and evidence["move"]["valid"]["deleted"]
    assert (
        evidence["move"]["collision"]["code"]
        and evidence["move"]["stale"]["code"] == "FS_STALE_VERSION"
    )
    assert (host.work / "taken.txt").read_bytes() == b"keep" and not (
        host.work / "move.txt"
    ).exists()
    assert (host.work / "moved.txt").read_bytes().endswith(b"One\r\nTwo\r\n")
    click("Pick")
    click("Back")
    wait("alpha")
    click("Pick")
    search.fill("")
    click("B/story.md")
    wait("beta")
    evidence["opened"] = tabs()
    assert len({t["content"] for t in tabs()}) == 2
    click("Pick")
    click("A/story.md")
    wait("alpha")
    evidence["dedup"] = tabs()
    assert len(tabs()) == 2
    titles = p.locator("[data-probe-title]:visible")
    before = titles.all_text_contents()
    a, b = [titles.nth(i).bounding_box() for i in range(2)]
    p.mouse.move(b["x"] + 5, b["y"] + 6)
    p.mouse.down()
    p.mouse.move(a["x"] + 1, a["y"] + 6, steps=20)
    p.wait_for_timeout(250)
    p.mouse.up()
    p.wait_for_timeout(300)
    evidence["dragged"] = titles.all_text_contents() == before[::-1]
    p.get_by_text(before[0], exact=True).click()
    p.locator('[data-file="A/story.md"]').get_by_text("Split", exact=True).click()
    wait("B/story.md")
    evidence["split"] = tabs()
    assert len({t["pane"] for t in tabs()}) == 2
    click("C.md")
    wait("gamma")
    wait("alpha")
    evidence["parallel"] = tabs()
    assert len({t["document"] for t in tabs()}) == 3
    p.locator('[data-file="A/story.md"]').get_by_text("Edit", exact=True).click()
    p.locator('[data-file="C.md"]').get_by_text("Edit", exact=True).click()
    wait("alpha!")
    wait("gamma!")
    for _ in range(100):
        if all(
            (host.work / file).read_bytes() == body
            for file, body in [
                ("A/story.md", b"alpha!"),
                ("B/story.md", b"beta"),
                ("C.md", b"gamma!"),
            ]
        ):
            break
        p.wait_for_timeout(100)
    else:
        raise AssertionError("independent saves did not reach disk")
    evidence["separateSaves"] = True
    p.locator('[data-file="A/story.md"]').get_by_text("Close", exact=True).click()
    wait("gamma!")
    p.locator('[data-file="C.md"]').get_by_text("Pick", exact=True).click()
    click("B/story.md")
    wait("beta")
    p.evaluate("""()=>{window.writingProbe.gestures=[];for(let e of ['click','dblclick','dragstart'])
      document.addEventListener(e,ev=>{if(ev.target.closest('[data-dockkit-tab]'))writingProbe.gestures.push(e)},true)}""")
    p.locator("[data-probe-title]:visible").first.dblclick()
    p.locator('[data-file="B/story.md"]').get_by_text("Quote", exact=True).click()
    message = "probe-note"
    model.begin_turn(
        [
            {
                "tool": "writing_editor",
                "args": {"action": "state"},
                "pause_for_input": True,
            }
        ],
        quote="SOURCE B/story.md beta",
        message=message,
    )
    composer = p.get_by_role(
        "textbox", name=re.compile("描述你想要构建|发消息或创建任务")
    )
    composer.press("Control+End")
    p.keyboard.insert_text(message)
    click("发送消息")
    for _ in range(100):
        if model.input_ready.is_set():
            break
        p.wait_for_timeout(100)
    assert model.input_ready.is_set()
    composer.press("Control+End")
    p.keyboard.insert_text("probe-followup")
    composer.press("Enter")
    p.wait_for_timeout(700)
    model.resume.set()
    for _ in range(80):
        if model.finished:
            break
        p.wait_for_timeout(100)
    evidence["quote"] = bool(model.finished) and not model.errors
    evidence["events"] = p.evaluate("writingProbe")
    log = host.home / ".dsh/probe.jsonl"
    for _ in range(80):
        if log.exists() and '"queued":true' in log.read_text("utf8"):
            break
        p.wait_for_timeout(100)
    evidence["messages"] = (
        [json.loads(line) for line in log.read_text("utf8").splitlines()]
        if log.exists()
        else []
    )
    evidence["quote"] = not model.errors and evidence["quote"]
    print("queue", evidence["events"]["queued"], "move", evidence["move"], flush=True)
    p.wait_for_timeout(900)
    p.reload(wait_until="domcontentloaded")
    wait("beta")
    wait("gamma!")
    evidence["restored"] = tabs()
    p.locator('[data-file="B/story.md"]').get_by_text("Close", exact=True).click()
    wait("gamma!")
    evidence["closed"] = p.evaluate("writingProbe.closed")
    assert {t["file"] for t in evidence["restored"]} == {"B/story.md", "C.md"}
    assert evidence["closed"] == [
        next(t["probe"] for t in evidence["opened"] if t["file"] == "B/story.md")
    ]
    assert evidence["quote"] and not model.errors and not evidence["errors"]
    assert [m["queued"] for m in evidence["messages"]] == [False, True]
    assert len({m["id"] for m in evidence["messages"] if m.get("id")}) == 2
    assert evidence["events"]["queued"] and evidence["messages"][0]["quote"]
    assert evidence["dragged"]
    prior = {t["file"]: t["document"] for t in evidence["parallel"]}
    assert all(t["document"] == prior[t["file"]] for t in evidence["restored"])
    assert {t["content"] for t in evidence["restored"]} == {
        t["content"] for t in evidence["parallel"] if t["file"] != "A/story.md"
    }
    assert len({t["pane"] for t in evidence["restored"]}) == 2
    assert evidence["events"]["closed"] == [
        next(t["probe"] for t in evidence["opened"] if t["file"] == "A/story.md")
    ]
    evidence["status"] = "PASS"
    print("PASS", evidence["host"], flush=True)


def main(prepare=prepare, exercise=exercise, instrumented=True):
    cfg = config.load()
    runtime.ensure(cfg)
    out = Path(tempfile.mkdtemp(prefix="writing-capabilities-"))
    print(out, flush=True)
    model = ModelServer()
    host = Host(out / "host", model.base_url, cfg)
    evidence = {
        "mocked": True,
        "host": "Web",
        "instrumented": instrumented,
        "errors": [],
    }
    try:
        prepare(host)
        host.start()
        evidence["dsh"] = host.builds["dsh"]
        with sync_playwright() as pw:
            browser = pw.chromium.launch(env=host.environment())
            context = browser.new_context(
                locale="zh-CN", viewport={"width": 1920, "height": 1000}
            )
            context.route(
                "**/*",
                lambda r: (
                    r.continue_()
                    if r.request.url.startswith(("http://127.0.0.1:", "data:", "blob:"))
                    else r.abort()
                ),
            )
            p = context.new_page()
            p.on("pageerror", lambda e: evidence["errors"].append(str(e)[:180]))
            try:
                exercise(p, host, model, out, evidence)
            except Exception:
                print(
                    p.locator("body").inner_text()[-450:],
                    evidence["errors"],
                    flush=True,
                )
                p.screenshot(path=out / "failed.png")
                raise
            finally:
                browser.close()
    finally:
        host.stop()
        model.close()
        (out / "result.json").write_text(
            json.dumps(evidence, ensure_ascii=False, indent=2), "utf8"
        )


if __name__ == "__main__":
    main()
