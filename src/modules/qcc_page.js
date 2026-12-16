(phase, allowed, site) => {
  const tyc = site === 'tyc';
  if (!allowed.includes(location.origin)) return { status: location.href === 'about:blank' ? 'waiting' : 'outside' };
  const visible = (el) => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility === 'visible';
  };
  const text = (el) => (el?.innerText || '').replace(/\s+/g, ' ').trim();
  const all = (sel, root = document) => [...root.querySelectorAll(sel)].filter(visible);
  const path = location.pathname;
  const modalSelector = '[role="dialog"], [aria-modal="true"], .ant-modal, .el-dialog, .modal, .vip-dialog, .svip-modal, [class*="popup" i], [class*="dialog" i]';
  const modals = all(modalSelector).filter((el) => text(el).length <= 6000);
  const verification = /安全验证|人机验证|访问异常|访问过于频繁|滑动.{0,8}验证|完成验证后|请输入验证码|验证后继续|security verification|access denied|too many requests/i;
  const login = /请先登录|登录后.{0,12}(查询|查看|搜索|继续)|扫码登录|验证码登录|账号密码登录|(?:登录企查查|登录天眼查)/;
  if (/(?:^|\/)(?:captcha|verify|verifycenter|challenge)(?:[/.]|$)/i.test(path) ||
      all('iframe[title*="验证码"], iframe[src*="captcha" i], input[placeholder*="验证码"]').length ||
      modals.some((m) => verification.test(text(m)))) return { status: 'verification' };
  if (/(?:^|\/)(?:login|signin|passport|user_login)(?:[/.]|$)/i.test(path) ||
      all('input[type="password"]').length || modals.some((m) => login.test(text(m)))) return { status: 'login' };
  const body = (document.body?.innerText || '').slice(0, 18000);
  if (verification.test(body)) return { status: 'verification' };
  if (/请先登录|登录后.{0,12}(查询|查看|搜索|继续)/.test(body)) return { status: 'login' };

  const point = (el) => {
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const hit = document.elementFromPoint(x, y);
    return hit && (hit === el || el.contains(hit)) ? { x, y } : null;
  };
  const promo = /升级\s*(?:S?VIP|会员)|会员优惠|限时优惠|企查查企业套餐|开通\s*S?VIP|活动推广|活动规则|推广弹窗/i;
  const adShells = [...modals, ...all('[class*="campaign" i],[class*="vip" i],[class*="promotion" i]')];
  for (const m of adShells) {
    if (!promo.test(text(m).slice(0, 4500))) continue;
    const close = all('button, [role="button"], [aria-label], [title], [class*="close" i]', m).find((el) => {
      const label = [el.getAttribute('aria-label'), el.getAttribute('title'), text(el)].filter(Boolean).join(' ');
      return /^(?:关闭(?:广告|弹窗|活动)?|close(?: ad| dialog)?|[×✕✖])(?:\s|$)/i.test(label) ||
        (typeof el.className === 'string' && /(?:^|[\s_-])(?:close|closebtn|closeicon)(?:$|[\s_-])/i.test(el.className) && !/购买|支付|开通/.test(label));
    });
    if (close) {
      const pt = point(close);
      if (pt) return { status: 'promo', point: pt };
    }
  }

  if (phase === 'results') {
    const groups = new Map();
    const detailPath = tyc ? /^\/company\/\d+\/?$/ : /^\/firm\/[\w-]+(?:\.html)?\/?$/;
    for (const a of all('a[href]')) {
      const name = text(a);
      const url = new URL(a.href, location.href);
      if (!allowed.includes(url.origin) || !detailPath.test(url.pathname) || !name || name.length > 160) continue;
      if (a.closest('header, footer, nav, .search-wrap, [class*="suggest" i], [class*="recommend" i], [class*="hot-search" i]')) continue;
      url.search = ''; url.hash = '';
      const card = a.closest('tr, .search-result-item, .search-list-item, .company-item, .company-card, [data-company-card]') || a.parentElement;
      const preferred = a.closest('main, [class*="search-result" i], [class*="search-list" i], table') ? 1 : 0;
      const row = { name, url: url.href, details: (card?.innerText || '').split('\n').map(s => s.trim()).filter(Boolean).join(' · ').slice(0, 460), preferred };
      if (!groups.has(url.href) || (groups.get(url.href).preferred < preferred)) groups.set(url.href, row);
      if (groups.size >= 80) break;
    }
    const rows = [...groups.values()];
    const inResults = /(?:^|\/)search(?:[/.]|$)/i.test(path) || !!document.querySelector('.search-result-item, .search-list-item, [data-company-card]');
    if (inResults && rows.length) return { status: 'done', firms: rows.filter(r => r.preferred || !rows.some(x => x.preferred)).slice(0, 25) };
    if (/暂无.{0,8}(结果|数据|相关企业)|未找到.{0,12}(企业|结果)|没有找到.{0,10}(企业|结果)|没有搜索到/.test(body)) return { status: 'empty' };
    if (/开通.{0,12}(会员|VIP).{0,12}(查看|解锁)|仅.{0,6}(会员|VIP).{0,8}(可见|可查看)/i.test(body)) return { status: 'restricted' };
    return { status: 'waiting' };
  }

  const inputs = all('input:not([disabled]):not([readonly])').filter(el => {
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    return ['text', 'search'].includes(type);
  });
  const buttonText = el => text(el) || el.value || el.getAttribute('aria-label') || '';
  const buttons = all('button, [role="button"], input[type="submit"], a, [class*="search-btn" i]')
    .filter(el => !el.disabled && (tyc ? /^(?:天眼一下|搜索|查公司)$/ : /^(?:查一下|搜索|查询|查企业)$/).test(buttonText(el)));
  const ranked = inputs.map(el => {
    const label = [el.placeholder, el.getAttribute('aria-label'), el.name, el.id, el.className].join(' ');
    const box = el.closest(tyc ? '.search-box, .tyc-hpa-header-suggest-content, form' : 'form');
    const found = buttons.find(b => box?.contains(b));
    const semantic = tyc && el.placeholder === '请输入公司名称、老板姓名、品牌名称等';
    const score = (semantic ? 20 : 0) + (tyc && el.closest('.hero .search-box, .hpahome-suggest-wrap') ? 10 : 0)
      + (/企业|公司|信用代码|搜索|查询|search|keyword/i.test(label) ? 5 : 0) + (found ? 4 : 0) + (el.type === 'search' ? 3 : 0);
    return { el, found, score };
  }).sort((a, b) => b.score - a.score);
  const input = ranked[0];
  if (!input?.score) return { status: 'waiting' };
  if (phase === 'select') {
    if (document.activeElement !== input.el) return { status: 'waiting' };
    input.el.select();
    return { status: 'selected' };
  }
  if (phase === 'input') {
    const pt = point(input.el);
    return pt ? { status: 'input', point: pt } : { status: 'covered' };
  }
  const button = input.found || buttons.find(b => text(b) === '查一下') || (buttons.length === 1 ? buttons[0] : null);
  if (button) {
    const pt = point(button);
    return pt ? { status: 'submit', point: pt, value: input.el.value } : { status: 'covered' };
  }
  return document.activeElement === input.el ? { status: 'enter', value: input.el.value } : { status: 'waiting' };
}
