from capabilities import main
from multidoc import prepare
from run import Session
from playwright.sync_api import expect


def exercise(p, host, model, out, evidence):
    runner = Session({}, out, host.cfg)
    runner.dirty = None
    p.on(
        "console",
        lambda msg: (
            print(msg.type, msg.text[:250], flush=True)
            if msg.type in ("error", "warning") and "token=" not in msg.text
            else None
        ),
    )
    runner._open(p, host)
    p.set_default_timeout(16000)
    expect.set_options(timeout=12000)

    def say(message, *args):
        model.begin_turn(
            [{"tool": tool, "args": a} for tool, a in args], message=message
        )
        runner._say(p, model, message, None)
        print([c.get("result", "")[:220] for c in model.turn_calls()], flush=True)

    say(
        "Open test manuscript",
        ("writing_editor", dict(action="open", path="A/story.md")),
    )
    area = p.get_by_role("textbox", name="写作正文")
    area.wait_for()

    def button(label):
        return (
            p.get_by_role("button", name=label, exact=True).filter(visible=True).first
        )

    def screen(label):
        p.screenshot(path=out / (label + ".png"), animations="disabled")
        evidence.setdefault("checks", []).append(label)
        print(label, flush=True)

    (host.work / "bad.txt").write_bytes(b"\xff\xff")
    button("打开文稿").click()
    search = p.get_by_role("textbox", name="搜索文稿")
    search.fill("bad")
    p.locator('.kw-drafts [title="bad.txt"]').click()
    expect(p.locator(".kw-library [role=alert]")).to_contain_text("UTF-8")
    search.fill("story")
    search.press("ArrowDown")
    active = p.locator(".kw-library [data-current=true]")
    expect(active).to_have_attribute("title", "B/story.md")
    assert active.get_attribute("id") == search.get_attribute("aria-activedescendant")
    assert active.evaluate("e=>getComputedStyle(e).outlineStyle==='solid'")
    screen("picker")
    search.press("Enter")
    expect(area).to_be_focused()
    p.keyboard.insert_text("Ω")
    expect(area).to_contain_text("Ω")
    file = host.work / "B/story.md"
    file.write_text("external", "utf8")
    button("比较版本").wait_for()
    p.set_viewport_size({"width": 360, "height": 650})
    p.wait_for_timeout(550)
    assert p.locator(".kw-pane:visible").first.evaluate(
        "e=>e.scrollWidth<=e.clientWidth+1"
    )
    screen("conflict")
    button("比较版本").click()
    dialog = p.get_by_role("dialog")
    expect(dialog).to_contain_text("external")
    expect(dialog).to_contain_text("Ω")
    screen("comparison")
    p.keyboard.press("Escape")
    button("丢弃修改").click()
    expect(dialog.get_by_role("button", name="取消")).to_be_focused()
    screen("discard")
    p.keyboard.press("Escape")
    expect(area).to_contain_text("Ω")
    assert file.read_text("utf8") == "external"
    button("恢复草稿").click()
    button("保存草稿到文件").wait_for()
    area.press("Control+End")
    p.keyboard.insert_text("!")
    p.wait_for_timeout(1100)
    assert file.read_text("utf8") == "external"
    area.press("Control+s")
    expect(dialog).to_contain_text("用草稿覆盖文件")
    expect(dialog.get_by_role("button", name="取消")).to_be_focused()
    screen("overwrite")
    p.keyboard.press("Escape")
    button("丢弃修改").click()
    dialog.get_by_role("button", name="丢弃修改").click()
    expect(area).to_contain_text("external")
    assert file.read_text("utf8") == "external"
    screen("kept-file")
    # A tab may appear before DSH publishes its navigation params.
    p.set_viewport_size({"width": 1440, "height": 864})
    p.wait_for_timeout(600)
    button("打开文稿").click()
    p.wait_for_timeout(320)
    button("新建文稿").click()
    expect(area).to_be_focused(timeout=6000)
    expect(p.locator('[data-writing-title][title="未命名.md"]').first).to_be_visible()
    p.keyboard.insert_text("fresh")
    expect(area).to_contain_text("fresh")
    assert file.read_text("utf8") == "external"
    screen("new-after-discard-320ms")
    p.locator('[data-writing-title][title="B/story.md"]').first.click()
    expect(area).to_contain_text("external")
    p.set_viewport_size({"width": 360, "height": 650})
    p.wait_for_timeout(550)
    area.press("Control+End")
    p.keyboard.insert_text("Keep")
    file.write_text("other", "utf8")
    button("恢复草稿").click()
    button("保存草稿到文件").click()
    dialog.get_by_role("button", name="覆盖文件").click()
    expect(dialog).to_be_hidden()
    assert file.read_text("utf8") == "externalKeep"
    screen("confirmed-save")
    area.press("Control+End")
    p.keyboard.insert_text("Copy")
    file.write_text("other2", "utf8")
    button("比较版本").click()
    expect(dialog).to_contain_text("other2")
    file.write_text("other3", "utf8")
    button("另存我的修改").click()
    expect(dialog).to_contain_text("other3")
    copy = file.with_name("story-副本.md")
    assert not copy.exists()
    button("另存我的修改").click()
    expect(dialog).to_be_hidden()
    expect(area).to_contain_text("externalKeepCopy")
    assert (
        file.read_text("utf8") == "other3"
        and copy.read_text("utf8") == "externalKeepCopy"
    )
    screen("saved-copy")
    p.set_viewport_size({"width": 1480, "height": 900})
    button("打开文稿").click()
    button("新建文稿").click()
    expect(area).to_be_focused()
    p.keyboard.insert_text("notes")
    p.wait_for_timeout(850)
    area.press("Control+s")
    field = dialog.get_by_role("textbox", name="文稿名称")
    for value in ["C.txt", "CON", "a/b", "未命名", ""]:
        field.fill(value)
        field.press("Enter")
        expect(dialog.get_by_role("alert")).to_be_visible()
    p.keyboard.press("Escape")
    expect(area).to_be_focused()
    expect(p.locator(".kw-pane:visible footer")).to_contain_text("草稿已暂存")
    screen("name-cancel")
    p.locator('[data-writing-title][title="A/story.md"]').first.click()
    say(
        "Edit A/story.md",
        ("read", dict(file_path="A/story.md")),
        ("edit", dict(file_path="A/story.md", old_string="alpha", new_string="delta")),
    )
    expect(area).to_contain_text("delta")
    button("对照原文").click()
    button("查看修改").click()
    expect(p.locator(".kw-pane:visible .wm-hit")).to_contain_text("delt")
    screen("ai-diff")
    button("撤销 AI 修改").click()
    expect(area).to_contain_text("alpha")
    button("已撤销 · 查看原文").wait_for()
    button("重做 AI 修改").click()
    expect(area).to_contain_text("delta")
    button("查看修改").wait_for()
    screen("ai-redo")
    p.set_viewport_size({"width": 360, "height": 650})
    p.wait_for_timeout(600)
    area.press("Control+a")
    button("引用").click()
    p.keyboard.insert_text("Ω")
    p.wait_for_timeout(450)
    screen("quoted")
    composer = (
        p.locator("[contenteditable=true]:visible")
        .filter(has=p.locator("[data-composer-quote]"))
        .first
    )
    expect(composer).to_contain_text("Ω")
    button("返回写作").click()
    expect(area).to_be_focused()
    screen("return")
    p.set_viewport_size({"width": 1480, "height": 900})
    p.wait_for_timeout(600)
    p.mouse.click(58, 870)
    p.get_by_text("设置", exact=True).last.click()
    p.get_by_text("深色", exact=True).last.click()
    p.get_by_text("中文", exact=True).last.click()
    p.get_by_text("English", exact=True).last.click()
    p.keyboard.press("Escape")
    p.emulate_media(color_scheme="dark")
    p.wait_for_timeout(550)
    expect(p.locator("html")).to_have_attribute("lang", "en")
    expect(p.get_by_role("textbox", name="Manuscript text")).to_contain_text("delta")
    screen("english")
    button("Open manuscript").click()
    expect(p.get_by_role("textbox", name="Search manuscripts")).to_be_focused()
    screen("english-picker")
    p.keyboard.press("Escape")
    expect(p.get_by_role("textbox", name="Manuscript text")).to_be_focused()
    p.locator("summary").filter(has_text="Locate passage").first.click()
    button("Locate passage").click()
    expect(p.locator(".kw-pane:visible .wm-hit")).to_contain_text("delta")
    screen("quote-location")
    assert not evidence["errors"]
    evidence["status"] = "PASS"


if __name__ == "__main__":
    main(prepare, exercise, False)
