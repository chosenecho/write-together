"""Two real Web pages, a forced process-tree kill and a cold browser with no drafts."""
import json
import tempfile
import time
from pathlib import Path

import psutil
from playwright.sync_api import sync_playwright
import config
import runtime
from host import Host
from model import ModelServer
from run import Session, digest


class StressHost(Host):
    def environment(self):
        env = super().environment()
        env['NODE_OPTIONS'] = '--require "' + Path(__file__).with_name('hold-save.cjs').resolve().as_posix() + '"'
        return env


def main():
    cfg = config.load()
    runtime.ensure(cfg)
    out = Path(tempfile.mkdtemp(prefix='writing-stress-'))
    print(out, flush=True)
    model = ModelServer()
    host = StressHost(out / 'host', model.base_url, cfg)
    runner = Session({}, out, cfg)
    runner.dirty = None
    report = {'status':'FAIL','scripted':True,'steps':[]}

    def record(step, **data):
        print(step, data, flush=True)
        report['steps'].append(dict(step=step, **data))
        (out/'result.json').write_text(json.dumps(report, ensure_ascii=False, indent=2),'utf8')

    try:
        host.prepare()
        host.start()
        record('package', **host.builds)
        path = 'large.txt'
        file = host.work/path
        title = 'create '+path

        def memory():
            proc = psutil.Process(host.proc.pid)
            return sum(p.memory_info().rss for p in [proc]+proc.children(recursive=True) if p.is_running())

        with sync_playwright() as pw:
            browser = pw.chromium.launch(env=host.environment())

            def context(**opts):
                ctx = browser.new_context(locale='zh-CN', **opts)
                ctx.route('**/*',lambda r:r.continue_() if r.request.url.startswith(
                    ('http://127.0.0.1:', 'data:', 'blob:')) else r.abort())
                return ctx

            def editor(p):
                return p.get_by_role('textbox', name='写作正文')

            def join(ctx, opener=None):
                if opener:
                    with opener.expect_popup() as popup:
                        opener.evaluate("() => {window.peer=window.open('about:blank')}")
                    p = popup.value
                else:
                    p = ctx.new_page()
                p.goto(host.url, wait_until='domcontentloaded')
                p.get_by_text(title, exact=True).first.click(timeout=25000)
                p.wait_for_timeout(1200)
                record('join', ui=p.locator('body').inner_text()[-150:])
                editor(p).wait_for(timeout=7000)
                return p

            ctx = context()
            a = ctx.new_page()
            runner._open(a,host)
            model.begin_turn([{'tool':'writing_editor','args':dict(action='create',path=path,text='磁盘')}],message=title)
            runner._say(a,model,title,None)
            editor(a).wait_for()
            clean = ctx.storage_state()
            b = join(ctx)
            assert editor(b).input_value() == '磁盘'
            editor(a).fill('仅宿主已接收')
            b.wait_for_function("document.querySelector('.ka-writing-paper')?.value==='仅宿主已接收'",timeout=3000)
            host.stop()
            assert file.read_text('utf8') == '磁盘'
            record('kill-before-save', disk=digest(file))
            ctx.close()
            host.log = out/'restart.log'
            host.start()
            ctx = context(storage_state=clean)
            a = join(ctx)
            assert editor(a).input_value() == '仅宿主已接收'
            assert file.read_text('utf8') == '磁盘'
            record('cold recovery', ui=a.locator('.kw-pane footer').inner_text())
            a.get_by_role('button', name='保存', exact=True).click()
            a.wait_for_timeout(900)
            assert file.read_text('utf8') == '仅宿主已接收'
            b = join(ctx)
            before = memory()
            body = ('书'*79+'\n')*4400
            file.write_bytes(body.encode())
            message = 'open large.txt'
            model.begin_turn([{'tool':'writing_editor','args':dict(action='open',path=path)}], message=message)
            runner._say(a,model,message,None)
            record('opened', ui=a.locator('.kw-pane footer').inner_text(), length=len(editor(a).input_value()))
            assert editor(a).input_value() == editor(b).input_value() == body
            start = time.monotonic()
            a.bring_to_front()
            editor(a).press('Control+End')
            for char in '春夏秋冬天地山水':
                a.keyboard.insert_text(char)
                body += char
            elapsed = time.monotonic()-start
            for _ in range(100):
                if file.read_text('utf8') == body:
                    break
                a.wait_for_timeout(150)
            record('large', bytes=len(body.encode()), input_s=elapsed, total_s=time.monotonic()-start,
                   disk=digest(file), size=file.stat().st_size, before=before, rss=memory(),
                   footer=a.locator('.kw-pane footer').inner_text())
            assert file.read_text('utf8') == editor(b).input_value() == body
            b.close()
            for i in range(4):
                b = join(ctx)
                assert editor(b).input_value() == body
                b.close()
            record('rejoin', rss=memory())
            marker = host.home/'.dsh'/'hold-save'
            marker.touch()
            editor(a).fill('写入未决')
            for _ in range(100):
                if marker.with_suffix('.paused').exists():
                    break
                a.wait_for_timeout(100)
            assert marker.with_suffix('.paused').exists(), 'pending boundary not reached'
            host.stop()
            domain = host.home/'.dsh'/'storages'/'dsh_writing.json'
            row = next(iter(json.loads(domain.read_text('utf8'))['tables']['sessions'].values()))
            assert row['draft']=='写入未决' and row['pending']==path
            assert file.read_text('utf8')==body
            record('pending', revision=row['revision'], disk=digest(file))
            marker.unlink()
            ctx.close()
            host.log = out/'pending.log'
            host.start()
            ctx = context(storage_state=clean)
            a = join(ctx)
            assert editor(a).input_value()=='写入未决'
            assert '待核对' in a.locator('.kw-pane footer').inner_text()
            a.close()
            time.sleep(1.2)
            assert file.read_text('utf8')==body
            a = join(ctx)
            assert editor(a).input_value()=='写入未决'
            record('disconnected during review',disk=digest(file))
            assert file.read_text('utf8')==body
            a.get_by_role('button', name='保存', exact=True).click()
            a.wait_for_timeout(1200)
            assert file.read_text('utf8')=='写入未决'
            b = join(ctx,a)
            a.evaluate('''() => {
              for(const [w,value] of [[window,'窗口甲'],[window.peer,'窗口乙']]){
                const el=w.document.querySelector('.ka-writing-paper')
                Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype,'value').set.call(el,value)
                el.dispatchEvent(new w.Event('input',{bubbles:true}))
              }
            }''')
            a.wait_for_timeout(2000)
            disk = file.read_text('utf8')
            record('concurrent', disk=disk, left=editor(a).input_value(), right=editor(b).input_value(),
                   statuses=[p.locator('.kw-pane footer').inner_text() for p in (a,b)])
            assert editor(a).input_value()=='窗口甲' and editor(b).input_value()=='窗口乙'
            assert disk in ('窗口甲','窗口乙')
            loser = b if disk=='窗口甲' else a
            assert loser.evaluate('''() => Object.keys(localStorage).some(k=>
                k.startsWith('dsh-writing:v2:draft:') && JSON.parse(localStorage.getItem(k)).text===document.querySelector('.ka-writing-paper').value)''')
            # Keep the second writer's conflict and add a new composition that has
            # not been submitted. Neither candidate may overwrite the saved one.
            winner = a if loser == b else b
            editor(winner).evaluate('''el => {
              el.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}))
              Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(el,'组词中断')
              el.dispatchEvent(new InputEvent('input',{bubbles:true,isComposing:true}))
            }''')
            winner.wait_for_timeout(350)
            assert editor(winner).input_value()=='组词中断'
            expected = {editor(loser).input_value(),'组词中断'}
            def stashes(page):
                return page.evaluate('''() => Object.keys(localStorage)
                    .filter(k=>k.startsWith('dsh-writing:v2:draft:'))
                    .map(k=>JSON.parse(localStorage.getItem(k))).filter(d=>d.schema===2).map(d=>d.text)''')
            assert set(stashes(winner))==expected
            host.stop()
            saved = digest(file)
            assert file.read_text('utf8') == disk
            a.close()
            b.close()
            host.log=out/'composition.log'
            host.start()
            a = join(ctx)
            choices = a.get_by_role('combobox', name='选择暂存').locator('option').all_inner_texts()
            assert len(choices)==2 and all(any(text in name for name in choices) for text in expected)
            assert editor(a).input_value()==disk and digest(file)==saved
            a.get_by_role('button', name='另存暂存', exact=True).click()
            a.wait_for_timeout(1400)
            copies = list(host.work.glob('large-恢复-*.txt'))
            assert len(copies)==1 and digest(file)==saved
            copied=copies[0].read_text('utf8')
            assert sorted([copied,*stashes(a)])==sorted(expected)
            record('two candidates', choices=choices, disk=digest(file), copy=copied, remaining=stashes(a))
            report['status']='PASS'
            record('done')
    finally:
        host.stop()
        model.close()


if __name__ == '__main__':
    main()
