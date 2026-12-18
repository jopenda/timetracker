/**
 * GitHub Actions에서 실행되는 단독 스크립트
 * 환경변수(GitHub Secrets)에서 계정 정보를 읽어 자동화 실행
 */

const path = require('path');
const fs   = require('fs');

// 실패 이유를 GitHub 실행 화면의 Annotations에 표시 (GitHub 로그인 없이도 보임)
function reportError(msg) {
  const oneLine = String(msg).replace(/\r?\n/g, ' ');
  console.error(`❌ ${oneLine}`);
  if (process.env.GITHUB_ACTIONS) {
    console.log(`::error title=근태 자동화 실패::${oneLine.replace(/%/g, '%25')}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### ❌ 근태 자동화 실패\n\n${oneLine}\n`);
    }
  }
}

const { getPljekAttendance } = require('./automation/pljec');
const { logWorkToJira }      = require('./automation/jira');

// data 폴더 생성 (디버그 스크린샷 저장용)
if (!fs.existsSync('data')) fs.mkdirSync('data');

async function main() {
  const pljecCreds = {
    email:    process.env.PLJEC_EMAIL,
    password: process.env.PLJEC_PASSWORD,
    // 수동 실행 시 테스트용으로 지정한 퇴근 시간 (없으면 PLJEC 실제 기록 사용)
    clockOutOverride: (process.env.CLOCK_OUT_OVERRIDE || '').trim() || undefined
  };
  const jiraCreds = {
    email:    process.env.JIRA_EMAIL,
    password: process.env.JIRA_PASSWORD
  };
  const issue            = process.env.JIRA_ISSUE         || 'SLSIXPU-1';
  const worklogAttribute = process.env.WORKLOG_ATTRIBUTE  || 'PI';

  // 필수값 확인
  if (!pljecCreds.email || !pljecCreds.password) {
    reportError('PLJEC_EMAIL 또는 PLJEC_PASSWORD 환경변수가 없습니다.');
    process.exit(1);
  }
  if (!jiraCreds.email || !jiraCreds.password) {
    reportError('JIRA_EMAIL 또는 JIRA_PASSWORD 환경변수가 없습니다.');
    process.exit(1);
  }

  console.log('🔄 근태 자동화 시작...');

  // ── 기록할 날짜 결정 (KST) ─────────────────────────────
  // 1) 수동 실행에서 날짜(TARGET_DATE)를 지정했으면 그 날짜
  // 2) 예약 실행이 GitHub 지연으로 다음 날 18시 이전에 시작됐으면 → 전날
  // 3) 그 외 → 오늘
  const kstDate = d => d.toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' }); // YYYY-MM-DD
  const now       = new Date();
  const today     = kstDate(now);
  const yesterday = kstDate(new Date(now.getTime() - 24 * 60 * 60 * 1000));
  const kstHour   = Number(now.toLocaleString('en-US', { timeZone: 'Asia/Seoul', hour: '2-digit', hour12: false })) % 24;
  const manualDate = (process.env.TARGET_DATE || '').trim();

  let targetDate = today;
  if (manualDate) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(manualDate) || manualDate > today) {
      reportError(`날짜 형식이 잘못되었거나 미래 날짜입니다: "${manualDate}" (예: 2026-12-16)`);
      process.exit(1);
    }
    targetDate = manualDate;
    console.log(`📅 수동 지정 날짜: ${targetDate}`);
  } else if (process.env.GITHUB_EVENT_NAME === 'schedule' && kstHour < 18) {
    targetDate = yesterday;
    console.log(`⏰ 예약 실행이 지연되어 KST ${kstHour}시에 시작됨 → 전날(${targetDate}) 기록을 작성합니다.`);
  } else {
    console.log(`📅 날짜: ${targetDate}`);
  }
  pljecCreds.targetDate = targetDate;

  try {
    // STEP 1: PLJEC에서 출퇴근 시간 가져오기
    console.log('\n📍 PLJEC에서 출퇴근 시간 가져오는 중...');
    const attendance = await getPljekAttendance(pljecCreds);
    console.log(`✅ 출근: ${attendance.clockIn} / 퇴근: ${attendance.clockOut}`);

    // STEP 2: Jira Timetracker에 Log Work 입력
    console.log('\n📝 Jira에 worklog 입력 중...');
    await logWorkToJira(jiraCreds, {
      date:             targetDate,
      startTime:        attendance.clockIn,
      endTime:          attendance.clockOut,
      issue,
      worklogAttribute
    });

    console.log('\n✅ 완료!');
    console.log(`   날짜: ${targetDate} / 이슈: ${issue}`);
    console.log(`   출근: ${attendance.clockIn} → 퇴근: ${attendance.clockOut}`);
    process.exit(0);

  } catch (err) {
    reportError(`[${targetDate}] ${err.message}`);
    // 스크린샷이 있으면 경로 출력
    if (fs.existsSync('data/debug_pljec.png'))  console.error('   📸 data/debug_pljec.png 확인');
    if (fs.existsSync('data/debug_jira.png'))   console.error('   📸 data/debug_jira.png 확인');
    process.exit(1);
  }
}

main();
