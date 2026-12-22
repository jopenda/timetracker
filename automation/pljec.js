/**
 * PLJEC HR (hr.pljec.cloud) 에서 오늘의 출퇴근 시간을 가져옵니다.
 *
 * ⚠️  셀렉터 주의: 실제 DOM을 확인 후 필요하면 수정하세요.
 *   디버그 모드: headless: false 로 바꾸면 브라우저 창이 열립니다.
 */

const { chromium } = require('playwright');

/**
 * @param {string} [opts.targetDate]  읽을 날짜 "YYYY-MM-DD" (없으면 대시보드에 처음 뜨는 날짜 = 오늘)
 */
async function getPljekAttendance({ email, password, clockOutOverride, targetDate }) {
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });
  const context = await browser.newContext();
  const page    = await context.newPage();
  let stage = '로그인 페이지 열기';
  const network = trackRequests(page);

  try {
    // ── 1. 로그인 페이지 이동 ──────────────────────────────
    // ── 로그인 페이지로 직접 이동 ──────────────────────────────
    await page.goto('https://hr.pljec.cloud/main/login', { waitUntil: 'domcontentloaded', timeout: 60000 });

    // 로그인 폼이 있으면 로그인 (선택자 확인 완료)
    stage = '로그인';
    const loginForm = await page.$('#login_id');
    if (loginForm) {
      await page.fill('#login_id', email);
      await page.fill('#login_passwd', password);
      await page.click('button.login_btn');
      await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 });
    }

    // ── 2. 대시보드에서 출퇴근 시간 읽기 ─────────────────────
    // 선택자 확인 완료:
    //   출근: #home2_work_time_from_str  예) "08:52 AM"
    //   퇴근: #home2_work_time_to_str    예) "05:40 PM"
    await page.waitForTimeout(2000);
    stage = '대시보드 로딩(출근 시간 칸 찾기)';

    // 대시보드가 로드될 때까지 출근 시간 요소 대기
    // ⚠️ 새벽처럼 오늘 출근 기록이 아직 없으면 출근 칸이 비어 있어 "숨김" 상태임
    //    → 보이는지(visible)가 아니라 존재하는지(attached)만 확인하고, 날짜 표시가 뜰 때까지 대기
    await page.waitForSelector('#home2_work_time_from_str', { state: 'attached', timeout: 15000 });
    await page.waitForSelector('.home2_workdate', { state: 'visible', timeout: 15000 });

    // ── 3. 필요하면 ◀ 버튼으로 원하는 날짜까지 이동 ──────────
    //   날짜 표시: .home2_workdate  예) "2026.12.16(수)"
    //   이전 날짜: button.btn-work-date-wrapper.prev
    if (targetDate) {
      stage = `${targetDate} 날짜로 이동`;
      await moveToDate(page, targetDate, network);
    }

    // 시간은 날짜 글자보다 늦게 서버에서 도착함 (해외에 있는 GitHub 서버에서는 더 느림)
    stage = '출퇴근 시간 표시 대기';
    await network.waitForQuiet();
    await page.waitForFunction(
      () => /\d{1,2}:\d{2}/.test(document.querySelector('#home2_work_time_from_str')?.textContent || ''),
      null, { timeout: 15000 }
    ).catch(() => {});   // 끝까지 비어 있으면 아래에서 오류 처리

    stage = '출퇴근 시간 읽기';
    const clockInRaw  = await page.textContent('#home2_work_time_from_str');
    const clockOutRaw = await page.textContent('#home2_work_time_to_str');

    console.log('  출근 원본:', clockInRaw);
    console.log('  퇴근 원본:', clockOutRaw);

    const clockIn  = parseTimeStr(clockInRaw);
    let   clockOut = parseTimeStr(clockOutRaw);

    if (!clockIn) {
      await page.screenshot({ path: 'data/debug_pljec.png', fullPage: true });
      throw new Error(`15초를 기다려도 출근 시간이 비어 있습니다: "${clockInRaw}" (휴가·휴일이거나 화면이 로딩되지 않음)`);
    }

    if (clockOutOverride) {
      const override = parseTimeStr(clockOutOverride);
      if (!override) throw new Error(`지정한 퇴근 시간 형식이 잘못되었습니다: "${clockOutOverride}" (예: 17:30)`);
      console.warn(`  ⚠️  퇴근 시간 직접 지정: ${override} (PLJEC 기록 "${(clockOutRaw || '').trim()}" 무시)`);
      clockOut = override;
    } else if (!clockOut || !clockOutRaw || clockOutRaw.trim() === '' || clockOutRaw.includes('-')) {
      await page.screenshot({ path: 'data/debug_pljec.png', fullPage: true });
      throw new Error('퇴근 시간이 없습니다. 퇴근 버튼을 먼저 눌러주세요.');
    }

    if (clockOut <= clockIn) {
      throw new Error(`퇴근 시간(${clockOut})이 출근 시간(${clockIn})보다 빠르거나 같습니다.`);
    }

    return { clockIn, clockOut };

  } catch (err) {
    // 어느 단계에서 실패해도 화면을 남김 (Actions 아티팩트 screenshots)
    await page.screenshot({ path: 'data/debug_pljec.png', fullPage: true }).catch(() => {});
    const shown = await page.textContent('.home2_workdate', { timeout: 1000 }).catch(() => null);
    throw new Error(`PLJEC [${stage}] ${err.message.split('\n')[0]} (URL: ${page.url()}${shown ? `, 화면 날짜: ${shown.trim()}` : ''})`);
  } finally {
    await browser.close();
  }
}

// ─── 진행 중인 서버 요청 추적: 1초 동안 요청이 없으면 갱신 완료로 판단 ──
function trackRequests(page) {
  const pending = new Set();
  let lastActivity = Date.now();
  const isData = r => ['xhr', 'fetch', 'document', 'script'].includes(r.resourceType());
  const done = r => { if (pending.delete(r)) lastActivity = Date.now(); };
  page.on('request', r => { if (isData(r)) { pending.add(r); lastActivity = Date.now(); } });
  page.on('requestfinished', done);
  page.on('requestfailed', done);

  return {
    async waitForQuiet(quietMs = 1000, timeoutMs = 15000) {
      const start = Date.now();
      lastActivity = start;
      while (Date.now() - start < timeoutMs) {
        if (pending.size === 0 && Date.now() - lastActivity >= quietMs) return;
        await page.waitForTimeout(100);
      }
    }
  };
}

// ─── 대시보드 날짜를 targetDate("YYYY-MM-DD")로 이동 ─────────
async function moveToDate(page, targetDate, network) {
  const want = targetDate.replace(/-/g, '.');            // "2026.12.16"
  const shownDate = async () =>
    ((await page.textContent('.home2_workdate')) || '').trim().slice(0, 10);

  for (let i = 0; i <= 7; i++) {
    const shown = await shownDate();
    if (shown === want) {
      console.log(`  📆 PLJEC 날짜: ${shown}`);
      return;
    }
    if (i === 7 || !shown || shown < want) break;        // 지나쳤거나 너무 멀면 중단

    await page.click('button.btn-work-date-wrapper.prev');
    await page.waitForFunction(
      prev => (document.querySelector('.home2_workdate')?.textContent || '').trim().slice(0, 10) !== prev,
      shown, { timeout: 10000 }
    );
    await network.waitForQuiet();   // 이전 날짜의 시간을 잘못 읽지 않도록 응답이 끝날 때까지 대기
  }
  await page.screenshot({ path: 'data/debug_pljec.png', fullPage: true });
  throw new Error(`PLJEC에서 ${targetDate} 날짜로 이동하지 못했습니다. (현재: ${await shownDate()})`);
}

// ─── 텍스트에서 출퇴근 시간 추출 ────────────────────────────
// PLJEC 화면에서 "08:52 AM" 형태의 첫 번째 → 출근, 두 번째 → 퇴근
function extractClockIn(text) {
  const matches = [...text.matchAll(/(\d{1,2}:\d{2}\s*(?:AM|PM)?)/gi)];
  return matches[0] ? parseTimeStr(matches[0][1]) : null;
}

function extractClockOut(text) {
  const matches = [...text.matchAll(/(\d{1,2}:\d{2}\s*(?:AM|PM)?)/gi)];
  return matches[1] ? parseTimeStr(matches[1][1]) : null;
}

// "08:52 AM" 또는 "18:30" → "08:52" / "18:30"
function parseTimeStr(str) {
  if (!str) return null;
  str = str.trim();

  // AM/PM 형식
  const ampm = str.match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (ampm) {
    let h = parseInt(ampm[1], 10);
    const m   = ampm[2];
    const mer = ampm[3].toUpperCase();
    if (mer === 'PM' && h !== 12) h += 12;
    if (mer === 'AM' && h === 12) h = 0;
    return `${String(h).padStart(2, '0')}:${m}`;
  }

  // 24시간 형식
  const plain = str.match(/(\d{1,2}):(\d{2})/);
  if (plain) return `${plain[1].padStart(2, '0')}:${plain[2]}`;

  return null;
}

module.exports = { getPljekAttendance };
