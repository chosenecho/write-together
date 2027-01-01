"""Real packaged editor, disposable Harness workspace and scripted model."""

import json
from capabilities import main
from run import Session


def prepare(host):
    host.prepare()
    for name, body in [
        ("A/story.md", "alpha"),
        ("B/story.md", "beta"),
        ("C.txt", "gamma"),
    ]:
        f = host.work / name
        f.parent.mkdir(exist_ok=True)
        f.write_text(body, "utf8")


def exercise(p, host, model, out, evidence):
    runner = Session({}, out, host.cfg)
    runner.dirty = None
    if evidence["host"] == "Web":
        runner._open(p, host)
    p.set_default_timeout(6500)

    def say(message, *args):
        model.begin_turn(
            [{"tool": "writing_editor", "args": a} for a in args], message=message
        )
        runner._say(p, model, message, None)
        evidence.setdefault("turns", []).append(message)

    def click(name):
        p.locator(".kw-pane:visible").get_by_role(
            "button", name=name, exact=True
        ).first.click()

    def picker():
        click("打开文稿")

    area = p.get_by_role("textbox", name="写作正文")
    say("Open test manuscript", dict(action="open", path="A/story.md"))
    area.wait_for()
    picker()
    p.locator('.kw-drafts [title="B/story.md"]').click()
    p.get_by_text("beta", exact=True).first.wait_for()
    click("源码")
    area.press("Control+End")
    p.keyboard.insert_text(" B")
    picker()
    p.locator('.kw-drafts [title="A/story.md"]').click()
    p.get_by_text("alpha", exact=True).first.wait_for()
    area.press("Control+End")
    p.keyboard.insert_text(" A")
    p.wait_for_timeout(1300)

    def verify():
        for folder, body in [("A", "alpha A"), ("B", "beta B")]:
            assert (host.work / folder / "story.md").read_text("utf8") == body
        assert p.locator("[data-writing]").count() == 2

    verify()
    before = sorted(
        p.locator("[data-writing]").evaluate_all("els=>els.map(e=>e.dataset.writing)")
    )
    assert len(set(before)) == 2
    p.reload()
    p.get_by_text("alpha A", exact=True).first.wait_for(timeout=17000)
    p.locator('[data-writing-title][title="B/story.md"]').first.click()
    p.get_by_text("beta B", exact=True).first.wait_for()
    verify()
    assert before == sorted(
        p.locator("[data-writing]").evaluate_all("els=>els.map(e=>e.dataset.writing)")
    )

    def menu(label):
        click("更多")
        p.get_by_role("menuitem", name=label, exact=True).click()

    picker()
    p.screenshot(path=out / "library.png")
    p.get_by_role("textbox", name="搜索文稿").fill("C.txt")
    assert p.locator(".kw-drafts button").count() == 1
    assert p.get_by_role("button", name="新建选项").count() == 0
    click("新建文稿")
    p.get_by_text("未命名.md", exact=True).first.wait_for()
    area.click()
    p.keyboard.insert_text("第一篇")
    p.wait_for_timeout(1200)
    assert not (host.work / "未命名.md").exists()
    assert not p.get_by_role("dialog").count()
    p.get_by_role("button", name="命名并保存").wait_for()
    area.press("Control+s")
    field = p.get_by_role("textbox", name="文稿名称")
    field.wait_for()
    assert not p.locator("[role=dialog] select").count()
    p.screenshot(path=out / "first-save.png", animations="disabled")
    field.press("Escape")
    field.wait_for(state="hidden")
    assert "第一篇" in area.inner_text() and not (host.work / "未命名.md").exists()
    click("保存")
    field.fill("主题")
    field.press("Enter")
    p.locator('[data-writing-title][title="主题.md"]').first.wait_for()
    assert (host.work / "主题.md").read_text("utf8") == "第一篇"
    assert not (host.work / "未命名.md").exists()
    menu("另存副本")
    p.locator('[data-writing-title][title="主题-副本.md"]').first.wait_for()
    assert (host.work / "主题-副本.md").read_text("utf8") == "第一篇"
    menu("重命名")
    field.fill("修订")
    field.press("Enter")
    p.locator('[data-writing-title][title="修订.md"]').first.wait_for()
    assert (host.work / "修订.md").read_text("utf8") == "第一篇"
    assert not (host.work / "主题-副本.md").exists()
    assert not p.get_by_role("combobox", name="本次修改文稿").count()
    click("更多")
    p.get_by_role("menuitem", name="重命名").wait_for()
    for removed in ("指定为本次修改稿", "新建选项", "副本选项"):
        assert not p.get_by_role("menuitem", name=removed).count()
    p.keyboard.press("Escape")
    say("润色 A/story.md 的结尾", dict(action="state"))
    first = json.loads(model.turn_calls()[0]["result"])
    assert first["active_document_id"] == first["document_id"]
    assert first["path"] == "修订.md" and "explicit_document_id" not in first
    paths = {d["path"]: d["document_id"] for d in first["documents"]}
    assert paths["A/story.md"] != paths["B/story.md"]
    say("请修改《story》的结尾", dict(action="state"))
    same = json.loads(model.turn_calls()[0]["result"])
    assert same["active_document_id"] == first["active_document_id"]
    assert same["path"] == first["path"] and not same.get("requires_clarification")
    say("查看 A 的状态", dict(action="state", document_id=paths["A/story.md"]))
    selected = json.loads(model.turn_calls()[0]["result"])
    assert selected["path"] == "A/story.md"
    assert selected["active_document_id"] == first["active_document_id"]
    assert (host.work / "A/story.md").read_text("utf8") == "alpha A"
    assert (host.work / "B/story.md").read_text("utf8") == "beta B"
    say("查看当前稿", dict(action="state"))
    assert json.loads(model.turn_calls()[0]["result"])["path"] == "修订.md"
    menu("新建文稿")
    p.get_by_text("未命名.md", exact=True).first.wait_for()
    area.click()
    p.keyboard.insert_text("留住手写内容")
    p.wait_for_timeout(850)
    say("保存这篇手稿，取名散步", dict(action="save", name="散步"))
    p.locator('[data-writing-title][title="散步.md"]').first.wait_for()
    assert (host.work / "散步.md").read_text("utf8") == "留住手写内容"
    assert not (host.work / "未命名.md").exists()
    old = host.work / "未命名 (2).md"
    old.write_text("# 旧文\n\n旧稿正文", encoding="utf8")
    picker()
    p.locator('.kw-drafts [title="未命名 (2).md"]').click()
    p.get_by_text("旧稿正文", exact=True).first.wait_for()
    click("保存")
    field.wait_for()
    assert field.input_value() == "旧文"
    field.press("Enter")
    p.locator('[data-writing-title][title="旧文.md"]').first.wait_for()
    assert not old.exists()
    assert (host.work / "旧文.md").read_text("utf8") == "# 旧文\n\n旧稿正文"
    menu("新建文稿")
    p.get_by_text("未命名.md", exact=True).first.wait_for()
    count = p.locator("[data-writing-title]").count()
    say("请写一篇短文", dict(action="create", path="新作.md", text="全新作品"))
    p.get_by_text("全新作品", exact=True).first.wait_for()
    assert count == p.locator("[data-writing-title]").count()
    assert (host.work / "新作.md").read_text("utf8") == "全新作品"
    say(
        "请再写一篇",
        dict(action="create", path="另作.md", text="第二件作品", separate=True),
    )
    p.get_by_text("第二件作品", exact=True).first.wait_for()
    assert (host.work / "另作.md").read_text("utf8") == "第二件作品"
    for folder in ("A", "B"):
        p.locator(f'[data-writing-title][title="{folder}/story.md"]').first.click()
        area.click()
        p.keyboard.press("Control+a")
        click("引用")
    say("只比较这两段", dict(action="state"))
    refs = json.loads(model.turn_calls()[0]["result"])["references"]
    assert len(refs) == 2 and refs[0]["id"] != refs[1]["id"]
    verify_files = [
        (host.work / folder / "story.md").read_text("utf8") for folder in ["A", "B"]
    ]
    assert verify_files == ["alpha A", "beta B"]
    # Enter through the native plus / guide surface, as in the original report.
    p.get_by_role("button", name="新标签页", exact=True).first.click()
    p.get_by_text("写作", exact=True).first.click()
    p.get_by_role("textbox", name="搜索文稿").wait_for()
    p.locator('.kw-drafts [title="A/story.md"]').click()
    p.get_by_text("alpha A", exact=True).first.wait_for()
    assert p.locator("[data-writing]").count() == count + 1
    p.get_by_role("button", name="分栏", exact=True).first.click()
    p.get_by_text("写作", exact=True).first.click()
    p.locator('.kw-drafts [title="C.txt"]').click()
    p.get_by_role("textbox", name="写作正文").nth(1).wait_for()
    parallel = p.locator(".ka-writing-paper:visible")
    assert parallel.input_value() == "gamma"
    assert not p.get_by_role("combobox", name="本次修改文稿").count()
    parallel.press("Control+End")
    p.keyboard.insert_text(" C")
    p.wait_for_timeout(1100)
    assert (host.work / "C.txt").read_text("utf8") == "gamma C"
    assert (host.work / "A/story.md").read_text("utf8") == "alpha A"
    say("查看当前稿", dict(action="state"))
    assert json.loads(model.turn_calls()[0]["result"])["path"] == "C.txt"
    evidence["nativeSplit"] = True
    p.screenshot(path=out / "split.png", animations="disabled")
    assert not evidence["errors"]
    evidence["status"] = "PASS"
    print("PASS", evidence["host"], flush=True)


if __name__ == "__main__":
    main(prepare, exercise, False)
