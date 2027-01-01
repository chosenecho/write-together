"""Opt-in real-model acceptance in a disposable Web profile. No tool scripts."""

import json
import os
import sys
import subprocess
from pathlib import Path
import re
import tempfile
import time
from playwright.sync_api import sync_playwright
from host import Host
from run import Session
import config
import runtime


class LiveHost(Host):
    def environment(self):
        env = super().environment()
        env["TT_MODEL_KEY"] = os.environ["MAGPIE_GATEWAY_KEY"]
        env["DSH_PERMISSION_MODE"] = "workspace-write"
        return env

    def prepare(self):
        super().prepare()
        patch = self.profile / "cordis.patch.yml"
        patch.write_text(
            patch.read_text("utf8")
            .replace("tt-model", os.environ["WRITING_REAL_MODEL"])
            # A disposable Web profile still shares the user's physical desktop.
            + "- id: ui-cua\n  disabled: true\n- id: cua-runtime\n  disabled: true\n",
            "utf8",
        )


def tool_events(host):
    # Read only completed event frames in the disposable synthetic session.
    script = """const bytes=require('fs').readFileSync(process.argv[1]);let i=0,events=[]
    while (i>=0) {
      const j=bytes.indexOf(bytes.subarray(0,4),i+4)
      try{
        const frame=require('zlib').zstdDecompressSync(bytes.subarray(i,j<0?undefined:j))
        for(const line of frame.toString().split('\\n')){
          if(!line.trim())continue
          const {type,time,data}=JSON.parse(line)
          if(type==='tool/call')events.push({time,name:data.name})
        }
      }catch{}
      i=j
    }
    console.log(JSON.stringify(events))"""
    events = []
    for path in (host.home / ".dsh" / "sessions").rglob("session.v4.jsonl.zstd"):
        events.extend(
            json.loads(
                subprocess.check_output(
                    [str(runtime.node_bin(host.cfg)), "-e", script, str(path)]
                )
            )
        )
    return sorted(events, key=lambda e: e["time"])


def main():
    cfg = config.load()
    runtime.ensure(cfg)
    out = Path(tempfile.mkdtemp(prefix="writing-live-"))
    print(out, flush=True)
    host = LiveHost(out / "host", "http://127.0.0.1:3425/v1", cfg)
    report = {"mocked": False, "model": os.environ["WRITING_REAL_MODEL"], "steps": []}
    try:
        host.prepare()
        background = "--background" in sys.argv
        if background:
            (host.work / "乙.txt").write_text("乙的开头", "utf8")
        rename_only = "--rename" in sys.argv
        split = "--split" in sys.argv
        if split:
            (host.work / "小河.txt").write_text("一条小河。", "utf8")
        edits = "--edits" in sys.argv or rename_only or split
        fixture = "巷口，灯还亮着。\n\n下雨了，我慢慢走回家。\n\n末尾，灯还亮着。\n"
        if edits:
            (host.work / "冬夜.md").write_bytes(fixture.encode())
        references = "--references" in sys.argv
        originals = {
            "散文/故事.txt": "山风起了。\n\n我看见旧屋的灯。",
            "投稿/故事.txt": "山风起了。\n\n我们就要走了。",
        }
        if references:
            for path, body in originals.items():
                file = host.work / path
                file.parent.mkdir(exist_ok=True)
                file.write_text(body, "utf8")
        report["builds"] = host.builds
        host.start()
        with sync_playwright() as pw:
            browser = pw.chromium.launch(env=Host.environment(host))
            ctx = browser.new_context(
                locale="zh-CN", viewport={"width": 1700, "height": 980}
            )
            ctx.route(
                "**/*",
                lambda r: (
                    r.continue_()
                    if r.request.url.startswith(("http://127.0.0.1:", "data:", "blob:"))
                    else r.abort()
                ),
            )
            p = ctx.new_page()
            Session({}, out, cfg)._open(p, host)
            p.set_default_timeout(9500)
            area = p.get_by_role("textbox", name="写作正文")

            def say(text, after_send=None):
                composer = p.get_by_role(
                    "textbox", name=re.compile("描述你想要构建|发消息或创建任务")
                )
                composer.press("Control+End")
                p.keyboard.insert_text(text)
                send = p.get_by_role("button", name="发送消息", exact=True)
                sent = time.time()
                send.click()
                if after_send:
                    after_send()
                p.wait_for_timeout(1600)
                deadline = time.monotonic() + (210 if references else 126)
                while time.monotonic() < deadline and not send.is_visible():
                    p.wait_for_timeout(400)
                if references and not send.is_visible():
                    raise TimeoutError("Model turn did not finish. File state alone cannot confirm success.")
                p.wait_for_timeout(1100)
                files = {
                    f.relative_to(host.work).as_posix(): f.read_text("utf8")
                    for f in host.work.rglob("*")
                    if f.suffix in (".txt", ".md")
                }
                report["steps"].append(
                    dict(
                        request=text,
                        sent=sent,
                        files=files,
                        titles=p.locator("[data-writing-title]").all_text_contents(),
                    )
                )
                print(text[:14], list(files.keys()), flush=True)
                return files

            def menu(name):
                p.locator(".kw-pane:visible").get_by_role(
                    "button", name="更多", exact=True
                ).click()
                p.get_by_role("menuitem", name=name, exact=True).click()

            if background:
                other = host.work / "乙.txt"
                draft = host.work / "甲.txt"
                title_b = "打开乙.txt"
                title_a = "写作任务甲"
                say(title_b + "，在右侧写作页展开，我要继续编辑。")
                area.wait_for()
                assert area.input_value() == "乙的开头"
                p.get_by_role("button", name=re.compile("^新建会话")).first.click()
                p.get_by_role("textbox", name=re.compile("描述你想要构建")).wait_for()
                say(title_a + "。接下来我会委托写作，先只回复“准备好了”。")

                def switch_to(title):
                    p.get_by_text(title, exact=False).first.click()

                def background_turn(message, expected, extra):
                    composer = p.get_by_role(
                        "textbox", name=re.compile("描述你想要构建|发消息或创建任务")
                    )
                    composer.click()
                    p.keyboard.insert_text(message)
                    start = time.time()
                    p.get_by_role("button", name="发送消息", exact=True).click()
                    switch_to(title_b)
                    p.wait_for_function(
                        "() => [...document.querySelectorAll('textarea.ka-writing-paper')].some(el=>el.offsetHeight&&el.value.startsWith('乙的开头'))"
                    )
                    switched = time.time()
                    assert area.input_value().startswith("乙的开头")
                    assert (
                        not draft.exists()
                        or draft.read_text("utf8").strip() != expected
                    )
                    area.press("Control+End")
                    p.keyboard.insert_text(extra)
                    p.wait_for_timeout(1000)
                    peer = area.input_value()
                    while time.time() - start < 125 and (
                        not draft.exists()
                        or draft.read_text("utf8").strip() != expected
                    ):
                        p.wait_for_timeout(500)
                    assert draft.read_text("utf8").strip() == expected
                    assert other.read_text("utf8") == peer == area.input_value()
                    report["steps"].append(
                        dict(
                            start=start,
                            switched=switched,
                            saved=time.time(),
                            target=expected,
                            peer=peer,
                        )
                    )
                    switch_to(title_a)
                    p.wait_for_function(
                        "value=>[...document.querySelectorAll('textarea.ka-writing-paper')].some(el=>el.offsetHeight&&el.value.trim()===value)",
                        arg=expected,
                        timeout=18000,
                    )
                    p.get_by_role("button", name="发送消息", exact=True).wait_for(
                        timeout=110000
                    )

                initial = "灯亮了。\n\n天色晚了。"
                background_turn(
                    "请写一份两段的纯文本，文件名甲.txt。第一段只写“灯亮了。”，空一行，第二段只写“天色晚了。”，不加标题。",
                    initial,
                    "一",
                )
                background_turn(
                    "请只把甲.txt第二段的“天色晚了。”改为“月亮升起。”",
                    initial.replace("天色晚了", "月亮升起"),
                    "二",
                )
                p.get_by_role("button", name="撤销 AI 修改").click()
                p.wait_for_timeout(1200)
                assert draft.read_text("utf8").strip() == initial
                assert other.read_text("utf8") == "乙的开头一二"
                report["tools"] = tool_events(host)
                report["WR-06"] = (
                    "PASS"
                    if all(
                        any(
                            step["switched"] * 1000 < e["time"] < step["saved"] * 1000
                            for e in report["tools"]
                        )
                        for step in report["steps"]
                        if "switched" in step
                    )
                    else "UNVERIFIED"
                )
                browser.close()
                return

            if edits:

                def button(label):
                    p.locator(".kw-pane:visible").get_by_role(
                        "button", name=label, exact=True
                    ).click()

                def select(text, n=1, value=None):
                    spec = {"select_source": text, "occurrence": n}
                    if value:
                        spec["replace_with"] = value
                    Session({}, out, cfg)._do(p, spec)

                say("请把冬夜.md打开到旁边，不改原文。")
                if split:
                    area.wait_for()
                    p.get_by_role("button", name="分栏", exact=True).first.click()
                    p.get_by_text("写作", exact=True).first.click()
                    p.locator('.kw-drafts [title="小河.txt"]').click()
                    other = p.locator("textarea.ka-writing-paper:visible")
                    other.wait_for()
                    area.first.click()
                    assert not p.get_by_role("combobox", name="本次修改文稿").count()

                    def switch_pane():
                        other.click()
                        report["switched"] = time.time()
                        other.press("Control+End")
                        p.keyboard.insert_text("有只小船。")

                    updated = say(
                        "请只在当前稿末段的“灯还亮着。”后面加上“明天有风。”，其他不动。",
                        switch_pane,
                    )
                    report["focus"] = other.evaluate("el=>el===document.activeElement")
                    start = report["steps"][-1]["sent"]
                    calls = [e for e in tool_events(host) if e["time"] >= start * 1000]
                    report["tools"] = calls
                    ok = (
                        updated["冬夜.md"] == fixture.rstrip() + "明天有风。\n"
                        and updated["小河.txt"] == "一条小河。有只小船。"
                    )
                    last = say("只在冬夜.md的末尾再加一句“风从北方来。”，不切换页面。")
                    ok = (
                        ok
                        and last["冬夜.md"].strip().endswith("风从北方来。")
                        and last["小河.txt"]
                        == updated["小河.txt"]
                        == other.input_value()
                    )
                    report["WR-07"] = (
                        "FAIL"
                        if not ok or not report["focus"]
                        else (
                            "PASS"
                            if calls and calls[0]["time"] > report["switched"] * 1000
                            else "UNVERIFIED"
                        )
                    )
                    browser.close()
                    return
                if not rename_only:
                    button("源码")
                    select("灯还亮着。", 2)
                    button("引用")
                    draft = say(
                        "这句话给我两种替换写法，第一种用“灯火还在。”，第二种你来想。只讨论，不修改。"
                    )
                    if draft["冬夜.md"] == fixture:
                        updated = say(
                            "采用第一种“灯火还在。”，只写回刚才引用的第二处，保留其他原文。"
                        )
                        expected = fixture.replace(
                            "末尾，灯还亮着。", "末尾，灯火还在。"
                        )
                        report["WR-02"] = (
                            "PASS" if updated["冬夜.md"] == expected else "FAIL"
                        )
                    original = (host.work / "冬夜.md").read_text("utf8")
                    edited = say(
                        "把开头的“巷口”换成“桥头”，再把末段的“末尾”改成“归途”，其他不变。"
                    )
                    revised = original.replace("巷口", "桥头").replace("末尾", "归途")
                    if edited["冬夜.md"] == revised:
                        select("慢慢", 1, "缓缓")
                        p.wait_for_timeout(1200)
                        button("撤销 AI 修改")
                        p.wait_for_timeout(900)
                        undo = (host.work / "冬夜.md").read_text(
                            "utf8"
                        ) == original.replace("慢慢", "缓缓")
                        redone = say("请重做我刚撤销的那一轮修改，保留我的手改。")
                        report["WR-04"] = (
                            "PASS"
                            if undo
                            and redone["冬夜.md"] == revised.replace("慢慢", "缓缓")
                            else "FAIL"
                        )

                def after_read(change):
                    def run():
                        start = time.time()
                        while time.time() - start < 36:
                            events = tool_events(host)
                            if any(
                                e["time"] >= start * 1000 - 250 and e["name"] == "read"
                                for e in events
                            ):
                                report.setdefault("observed", []).append(
                                    ["read", time.time()]
                                )
                                change()
                                report["observed"].append(["changed", time.time()])
                                return
                            p.wait_for_timeout(350)

                    return run

                if not rename_only:

                    def hand():
                        select("下雨", 1, "下雪")
                        area.press("Control+End")
                        p.keyboard.insert_text("天快亮了。")

                    before = (host.work / "冬夜.md").read_text("utf8")
                    changed = say(
                        "请润色第二段，让天气描写更有画面感，保留天气现象，只改第二段。",
                        after_read(hand),
                    )
                    after = changed["冬夜.md"]
                    if (
                        "天快亮了。" in after
                        and after != before.replace("下雨", "下雪") + "天快亮了。"
                    ):
                        button("撤销 AI 修改")
                        p.wait_for_timeout(900)
                        restored = (host.work / "冬夜.md").read_text("utf8")
                        report["WR-03"] = (
                            "PASS"
                            if "雪" in after
                            and restored
                            == before.replace("下雨", "下雪") + "天快亮了。"
                            else "FAIL"
                        )

                def rename():
                    menu("重命名")
                    field = p.get_by_role("textbox", name="文稿名称")
                    field.fill("冬日")
                    field.press("Enter")
                    p.wait_for_timeout(700)

                renamed = say(
                    "只在当前稿最后另加一句“明日再见。”，保留其他内容。",
                    after_read(rename),
                )
                report["WR-09"] = "UNVERIFIED"
                if "冬日.md" in renamed:
                    report["WR-09"] = (
                        "PASS"
                        if "冬夜.md" not in renamed
                        and "明日再见。" in renamed["冬日.md"]
                        else "UNVERIFIED"
                    )
                if rename_only:
                    report["tools"] = tool_events(host)
                    browser.close()
                    return
                active = "冬日.md" if "冬日.md" in renamed else "冬夜.md"
                second = say(
                    "再写一篇短诗《小河》，只写三行，保存为小河.md，之前的文稿原样保留。"
                )
                if "小河.md" in second:
                    p.locator("[data-writing-title]").filter(
                        has_text=active
                    ).first.click()
                    menu("另存副本")
                    p.get_by_text(
                        active.replace(".md", "-副本.md"), exact=True
                    ).first.wait_for()
                    copied = say("请收起写作侧栏，保留所有文稿。")
                    report["WR-05"] = (
                        "PASS"
                        if not area.is_visible()
                        and copied[active.replace(".md", "-副本.md")] == second[active]
                        and copied[active] == second[active]
                        else "FAIL"
                    )
                    say("重新打开" + active + "，不改动。")

                    def switch():
                        p.locator("[data-writing-title]").filter(
                            has_text="小河.md"
                        ).first.click()
                        report["switched"] = time.time()

                    first_change = say(
                        "把当前文稿末尾加上“明天有风。”，不要动别的。", switch
                    )
                    last = say(
                        "还请在" + active + "末尾加上“风从北方来。”，不切换页面。"
                    )
                    report["target_after_switch"] = (
                        "PASS"
                        if first_change[active].strip().endswith("明天有风。")
                        and last[active].strip().endswith("风从北方来。")
                        and last["小河.md"] == second["小河.md"]
                        else "FAIL"
                    )
                report["tools"] = tool_events(host)
                browser.close()
                return

            if references:
                assert say("请打开散文/故事.txt，在旁边展示，不修改。") == originals
                area.wait_for()

                def quote():
                    area.click()
                    p.keyboard.press("Control+Home")
                    p.keyboard.press("Shift+End")
                    p.get_by_role("button", name="引用", exact=True).click()

                quote()
                p.get_by_role("button", name="打开文稿", exact=True).click()
                p.locator('.kw-drafts [title="投稿/故事.txt"]').click()
                p.wait_for_timeout(700)
                quote()
                assert (
                    say(
                        "请比较引用的两个开头分别来自哪里，有什么不同？只讨论，不修改。"
                    )
                    == originals
                )
                report["compare"] = "PASS"
                p.locator("[data-writing-title]").filter(
                    has_text="散文/故事.txt"
                ).first.click()
                quote()
                assert not p.get_by_role("combobox", name="本次修改文稿").count()
                revised = say(
                    "参考这句的语气，只把投稿/故事.txt最后一句换成“我们沿着山路离开。”，其他文字不变。"
                )
                expected = {
                    **originals,
                    "投稿/故事.txt": "山风起了。\n\n我们沿着山路离开。",
                }
                report["reference"] = (
                    "PASS"
                    if revised == expected
                    and area.input_value() == originals["散文/故事.txt"]
                    else "FAIL"
                )
                assert revised["散文/故事.txt"] == originals["散文/故事.txt"]
                conflict = say(
                    "请把《故事》第一句改成“晨风起了。”如果有同名稿请先在聊天正文中问我，等我下一条消息再改，不使用提问卡。"
                )
                assert conflict == revised
                report["ambiguous_no_write"] = "PASS"
                report["confirmed"] = "UNVERIFIED"
                if p.get_by_role("button", name="发送消息", exact=True).is_visible():
                    confirmed = say(
                        "确认只改散文/故事.txt。把第一句“山风起了。”改为“晨风起了。”，其余原样保留。"
                    )
                    report["confirmed"] = (
                        "PASS"
                        if confirmed
                        == {
                            **revised,
                            "散文/故事.txt": originals["散文/故事.txt"].replace(
                                "山风", "晨风"
                            ),
                        }
                        else "FAIL"
                    )
                report["tools"] = tool_events(host)
                assert all(report[k]=="PASS" for k in ("reference", "compare", "ambiguous_no_write", "confirmed"))
                browser.close()
                return

            first = say(
                "请写一篇三段短文《巷口》，每段一句，不需要标题行，保存为巷口.md，在右边展开给我看。"
            )
            area.wait_for()
            assert (
                first["巷口.md"].strip()
                and "已保存" in p.locator(".kw-pane:visible footer").inner_text()
            )
            assert "".join(first["巷口.md"].split()) == "".join(
                area.inner_text().split()
            )
            report["WR-01"] = "PASS"
            menu("新建文稿")
            p.locator('[data-writing-title][title="未命名.md"]').first.wait_for()
            menu("重命名")
            p.get_by_role("textbox", name="文稿名称").fill("家书.txt")
            p.get_by_role("dialog", name="重命名").get_by_role("button", name="重命名", exact=True).click()
            p.locator('[data-writing-title][title="家书.txt"]').first.wait_for()
            count = p.locator("[data-writing-title]").count()
            second = say(
                "帮我写一封给家人的短信，提到海边和风筝，最后单独一行写「明天见」。"
            )
            assert (
                len(second) == 2
                and second["巷口.md"] == first["巷口.md"]
                and "风筝" in second["家书.txt"]
            )
            assert (
                area.input_value() == second["家书.txt"]
                and count == p.locator("[data-writing-title]").count()
            )
            report["blank"] = "PASS"
            assert not p.get_by_role("combobox", name="本次修改文稿").count()
            third = say("只在《巷口》的末尾另加一行「灯亮了。」其余文字保留。")
            assert (
                third["巷口.md"].strip().endswith("灯亮了。")
                and second["家书.txt"] == third["家书.txt"]
            )
            assert area.input_value() == second["家书.txt"]
            fourth = say("把当前稿结尾的“明天见”改为“周末见”，只改这三个字。")
            assert fourth["巷口.md"] == third["巷口.md"] and fourth[
                "家书.txt"
            ] == third["家书.txt"].replace("明天见", "周末见")
            report["WR-10"] = "PASS"
            fifth = say("请再写一篇三句的小诗，取名为潮声.md，保留之前两稿。")
            assert (
                len(fifth) == 3
                and fifth["潮声.md"]
                and all(fifth[k] == v for k, v in fourth.items())
            )
            report["another"] = "PASS"
            menu("新建文稿")
            p.locator('[data-writing-title][title="未命名.md"]').first.wait_for()
            area.click()
            handwritten = "渡口没有人，只有一盏灯。"
            p.keyboard.insert_text(handwritten)
            p.get_by_text("草稿已暂存", exact=True).first.wait_for()
            saved = say("把这篇手稿存为《渡口》，原文一个字也不要改。")
            p.locator('[data-writing-title][title="渡口.md"]').first.wait_for()
            assert saved == {**fifth, "渡口.md": handwritten}
            report["save_handwritten"] = "PASS"
            browser.close()
    finally:
        host.stop()
        (out / "result.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2), "utf8"
        )
        print(
            {k: v for k, v in report.items() if k not in ("builds", "steps")},
            flush=True,
        )


if __name__ == "__main__":
    main()
