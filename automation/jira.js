/**
 * Jira Everit Timetracker 에 Log Work를 자동으로 제출합니다.
 *
 * 실제 화면(2026-12-17 확인)에서 사람이 하는 순서 그대로 입력:
 *   Log Work 버튼 → Description(PI) → Issue(검색 후 목록 선택)
 *   → Date → Start → End → Worklog Attributes(PI 입력 후 목록 선택) → Submit
 *
 * ⚠️  Atlassian Connect 앱이라 폼은 iframe 안에 있습니다.
 *    날짜 칸에서 Esc를 누르면 창 전체가 닫히므로 칸 이동은 Tab으로 합니다.
 */

const { chromium } = require('playwright');

const TIMETRACKER_URL = process.env.TIMETRACKER_URL ||
  'https://coasia.atlassian.net/plugins/servlet/ac/org.everit.jira.timetracker.plugin/timetracker-page' +
  '?project.key=SOLSLT&project.id=10105#!/matrix';

async function logWorkToJira(credentials, { date, startTime, endTime, issue, worklogAttribute, description }) {
  description = description || worklogAttribute;

  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });
  const context = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  const page    = await context.newPage();

  try {
    // ── 1. Timetracker 페이지 열기 (+ 로그인) ───────────────
    await page.goto(TIMETRACKER_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    if (page.url().includes('/login') || page.url().includes('id.atlassian.com')) {
      await handleAtlassianLogin(page, credentials);
      await page.goto(TIMETRACKER_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    }

    // ── 2. Timetracker iframe 찾기 ───────────────────────────
    const frame = await waitForTimetrackerFrame(page);

    console.log(`  날짜: ${date}, 출근: ${startTime}, 퇴근: ${endTime}`);
    console.log(`  이슈: ${issue}, Description: ${description}, Worklog Attribute: ${worklogAttribute}`);

    // ── 3. Log Work 창 열기 ──────────────────────────────────
    await frame.getByRole('button', { name: 'Log Work', exact: true }).first().click();
    const submitBtn = frame.getByRole('button', { name: 'Submit', exact: true }).first();
    await submitBtn.waitFor({ state: 'visible', timeout: 15000 });

    // ── 4. 입력 ──────────────────────────────────────────────
    // Description
    await typeInto(frame, page, 'Description', description);

    // Issue: 입력 후 자동완성 목록에서 선택
    await typeInto(frame, page, 'Issue', issue, { tab: false });
    await pickOption(frame, issue, 'Issue');

    // Date / Start / End: 입력 후 Tab (Esc 금지)
    await typeInto(frame, page, 'Date', date, { expect: date });
    await typeInto(frame, page, 'Start', startTime, { expect: startTime });
    await typeInto(frame, page, 'End', endTime, { expect: endTime });

    const duration = await (await fieldByLabel(frame, 'Duration')).inputValue().catch(() => '');
    console.log(`  Duration: ${duration}`);
    if (!duration || duration.trim() === '0m') {
      throw new Error(`근무 시간이 계산되지 않았습니다 (Duration: "${duration}")`);
    }

    // Worklog Attributes: 입력 후 목록에서 정확히 일치하는 항목 선택
    await typeInto(frame, page, 'Worklog Attributes', worklogAttribute, { tab: false });
    await pickOption(frame, worklogAttribute, 'Worklog Attributes', true);

    // ── 5. Submit ────────────────────────────────────────────
    await page.screenshot({ path: 'data/jira_before_submit.png' });
    await submitBtn.click();

    // 제출되면 Log Work 창이 닫힘 → Submit 버튼이 사라지는지로 확인
    try {
      await submitBtn.waitFor({ state: 'hidden', timeout: 15000 });
    } catch {
      const msg = await frame.locator('[class*="error" i], [role="alert"]').allInnerTexts().catch(() => []);
      throw new Error(`Submit 후에도 창이 닫히지 않았습니다. ${msg.filter(Boolean).join(' / ')}`);
    }

    await page.waitForTimeout(3000);
    await page.screenshot({ path: 'data/jira_after_submit.png' });
    console.log('  ✅ Jira Log Work 제출 완료');

  } catch (err) {
    await page.screenshot({ path: 'data/debug_jira.png', fullPage: true }).catch(() => {});
    throw new Error(`Jira 오류: ${err.message} (data/debug_jira.png 확인)`);
  } finally {
    await browser.close();
  }
}

// ─── Atlassian 로그인 ────────────────────────────────────
async function handleAtlassianLogin(page, { email, password }) {
  console.log('  🔐 Atlassian 로그인 중...');

  await page.waitForSelector('#username, input[name="username"], input[type="email"]', { timeout: 20000 });
  await page.locator('#username, input[name="username"], input[type="email"]').first().fill(email);
  await page.locator('#login-submit, button:has-text("Continue"), button[type="submit"]').first().click();

  await page.waitForSelector('#password, input[name="password"]', { timeout: 20000 });
  await page.locator('#password, input[name="password"]').first().fill(password);
  await page.locator('#login-submit, button:has-text("Log in"), button[type="submit"]').first().click();

  // 로그인 후 Jira로 돌아올 때까지 대기 (2단계 인증 등이 있으면 여기서 실패)
  await page.waitForURL(u => !/\/login|id\.atlassian\.com/.test(String(u)), { timeout: 30000 })
    .catch(() => { throw new Error(`Atlassian 로그인 후 진행되지 않습니다 (현재: ${page.url()}). 2단계 인증/추가 확인 화면일 수 있습니다.`); });
  console.log('  ✅ 로그인 완료');
}

// ─── Timetracker iframe 찾기: "Log Work" 버튼이 있는 하위 프레임 ──
async function waitForTimetrackerFrame(page) {
  for (let i = 0; i < 60; i++) {           // 최대 30초
    for (const frame of page.frames()) {
      if (frame === page.mainFrame()) continue;
      const n = await frame.getByRole('button', { name: 'Log Work', exact: true }).count().catch(() => 0);
      if (n > 0) return frame;
    }
    await page.waitForTimeout(500);
  }
  throw new Error('Timetracker 화면(Log Work 버튼)을 찾지 못했습니다.');
}

// ─── 라벨 글자로 입력칸 찾기 ──────────────────────────────
// 화면 라벨: "Description", "Issue*", "Date*", "Start*", "End*", "Duration*", "Worklog Attributes*"
async function fieldByLabel(frame, label) {
  const re = new RegExp(`^\\s*${label}\\s*\\*?\\s*$`, 'i');

  // 1) <label for=...> 로 연결된 경우
  const byLabel = frame.getByLabel(re).first();
  if (await byLabel.count().catch(() => 0)) return byLabel;

  // 2) 라벨 글자 바로 다음에 오는 입력칸
  //    "Issue<span>*</span>" 처럼 별표가 따로 붙어도 찾도록, 글자가 일치하는 가장 안쪽 요소 기준
  const t = `translate(normalize-space(.), '*', '')`;
  const xp =
    `xpath=//*[not(self::script) and not(self::style)][${t}='${label}']` +
    `[not(*[${t}='${label}'])]` +
    `/following::*[self::input or self::textarea][not(@type='hidden')][1]`;
  const byText = frame.locator(xp).first();
  if (await byText.count().catch(() => 0)) return byText;

  throw new Error(`'${label}' 입력칸을 찾지 못했습니다.`);
}

// ─── 입력칸 클릭 → 전체 선택 → 입력 → (Tab) ──────────────
async function typeInto(frame, page, label, value, { tab = true, expect } = {}) {
  const el = await fieldByLabel(frame, label);
  await el.click();
  await el.press('Control+A');
  await el.press('Backspace');
  await el.pressSequentially(String(value), { delay: 40 });
  if (tab) await el.press('Tab');
  await page.waitForTimeout(300);

  if (expect) {
    const v = (await el.inputValue().catch(() => '')).trim();
    if (v !== expect) throw new Error(`'${label}' 값이 "${expect}"로 들어가지 않았습니다 (현재: "${v}")`);
  }
}

// ─── 자동완성 목록에서 항목 선택 ─────────────────────────
async function pickOption(frame, text, label, exact = false) {
  const opt = exact
    ? frame.locator('li, [role="option"], div, span').filter({ hasText: new RegExp(`^\\s*${text}\\s*$`) }).last()
    : frame.locator('li, [role="option"], div, span').filter({ hasText: text })
        .filter({ hasNotText: /Favorites|Worked On|Project\/Filter/ }).last();
  try {
    await opt.waitFor({ state: 'visible', timeout: 10000 });
  } catch {
    throw new Error(`'${label}' 목록에서 "${text}" 항목을 찾지 못했습니다.`);
  }
  await opt.click();
  await frame.waitForTimeout(500);
}

module.exports = { logWorkToJira };
