"""Offline Chrome runs the board against the disposable Flask + review stack."""
from playwright.sync_api import sync_playwright, expect
import test_board as t


def check(browser, mode):
    f = t.Board()
    try:
        f.setUp()
        client = f.app.test_client()
        context = browser.new_context(offline=True, service_workers='block', viewport={'width':1280,'height':900})
        context.set_default_timeout(6000)
        decisions, errors, confirmations = [], [], []
        def serve(route):
            r = route.request
            if not r.url.startswith(t.br.BOARD):
                return route.abort()
            path = '/' + r.url[len(t.br.BOARD):]
            headers = {k:v for k,v in r.all_headers().items() if k in ('origin','referer','x-v5flash-client','content-type')}
            headers.update({k:t.HEADERS[k] for k in ('Host','X-Forwarded-User','X-Forwarded-Proto')})
            if path == '/api/review/decide':
                decisions.append(r.post_data_json['decision'])
                if mode == 'lost':
                    return route.abort()
            response = client.open(path, method=r.method, data=r.post_data_buffer, headers=headers,
                                   environ_overrides={'REMOTE_ADDR':t.PEER})
            if response.status_code >= 400 and not (mode == 'stale' and response.status_code == 409):
                errors.append((path, response.status_code, headers))
                print('unexpected',errors[-1])
            body = response.get_data()
            route.fulfill(status=response.status_code, body=body, headers={k:v for k,v in response.headers.items()
                          if k in ('Content-Type','Content-Security-Policy','Referrer-Policy','Cache-Control')})
            response.close()
        context.route('**/*',serve)
        p = context.new_page()
        p.on('pageerror', lambda e: errors.append(str(e)))
        p.goto(t.br.BOARD + ('' if mode=='approve' else '#memory-review'))
        expect(p.locator('#pending-count')).to_have_text('1')
        if mode=='approve':
            p.get_by_role('button',name='知识审核').click()
            expect(p.locator('#page-title')).to_have_text('审核长期知识')
            p.locator('#search').fill('no match')
            expect(p.locator('.review-empty')).to_contain_text('没有匹配')
            p.locator('#reset').click()
        expect(p.locator('.review-row')).to_contain_text(f.item['title'])
        expect(p.locator('#create')).to_be_hidden()
        if mode=='reject':
            for width in (320,390,760,900,1101,1150,390):
                p.set_viewport_size({'width':width,'height':800})
                assert p.evaluate('document.documentElement.scrollWidth <= innerWidth'), width
        p.get_by_role('button',name='查看证据',exact=False).click()
        expect(p.locator('#review-reason')).to_be_visible()
        expect(p.locator('#review-content')).to_contain_text('checkpoint:1:development@1')
        expect(p.locator('#review-content')).to_contain_text('evidence')
        expect(p.locator('#review-content')).to_contain_text('\\u202e')
        assert not p.locator('#review-content img, #review-content a').count()
        assert p.locator('#review-sheet').evaluate('e=>e.scrollWidth<=e.clientWidth')
        p.locator('#review-approve').click()
        assert not decisions and p.locator('#review-reason').evaluate('e=>!e.validity.valid')
        p.locator('#review-reason').fill('已核对测试证据')
        expect(p.locator('#review-reason')).to_have_value('已核对测试证据')
        p.evaluate('refresh()')
        expect(p.locator('#review-reason')).to_have_value('已核对测试证据')
        if mode=='stale':
            f.review('reject',t.REF['key'],'--version','1','--reason','fixture')
        def confirm(dialog):
            confirmations.append(dialog.message)
            if len(confirmations)==1:
                dialog.dismiss()
            else:
                dialog.accept()
        p.on('dialog', confirm)
        action = p.locator('#review-reject' if mode=='reject' else '#review-approve')
        action.click()
        assert not decisions and len(confirmations)==1 and t.REF['key'] in confirmations[0]
        expect(action).to_be_visible()
        action.click()
        if mode in ('lost','stale'):
            expect(p.locator('#review-error')).to_contain_text('未确认' if mode=='lost' else '已处理')
            expect(action).to_be_hidden()
            p.locator('#review-close').click()
        expect(p.locator('#review-sheet')).to_be_hidden()
        expect(p.locator('.review-row' if mode=='lost' else '.review-empty')).to_be_visible()
        assert decisions == ['reject' if mode=='reject' else 'approve']
        p.locator('#lock').click()
        expect(p.locator('#gate')).to_be_visible()
        assert not p.locator('#review-content').text_content() and not p.locator('#review-reason').count()
        assert not errors, errors
        assert f.hub_snapshot()==f.before
        print('Chrome PASS:',mode)
        context.close()
    finally:
        f.doCleanups()


if __name__=='__main__':
    with sync_playwright() as pw:
        with pw.chromium.launch(channel='chrome') as browser:
            for mode in ('approve','reject','stale','lost'):
                check(browser,mode)
