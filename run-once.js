/**
 * GitHub Actions에서 실행되는 단독 스크립트
 * 환경변수(GitHub Secrets)에서 계정 정보를 읽어 자동화 실행
 */

const path = require('path');
const fs   = require('fs');

const { getPljekAttendance } = require('./automation/pljec');
const { logWorkToJira }      = require('./automation/jira');

// data 폴더 생성 (디버그 스크린샷 저장용)
if (!fs.existsSync('data')) fs.mkdirSync('data');

async function main() {
  const pljecCreds = {
    email:    process.env.PLJEC_EMAIL,
    password: process.env.PLJEC_PASSWORD,
    // 퇴근 기록이 없을 때 사용할 임의 퇴근 시간 (비어 있으면 기존처럼 오류)
    fallbackClockOut: (process.env.FALLBACK_CLOCK_OUT || '').trim() || undefined
  };
  const jiraCreds = {
    email:    process.env.JIRA_EMAIL,
    password: process.env.JIRA_PASSWORD
  };
  const issue            = process.env.JIRA_ISSUE         || 'SLSIXPU-1';
  const worklogAttribute = process.env.WORKLOG_ATTRIBUTE  || 'PI';

  // 필수값 확인
  if (!pljecCreds.email || !pljecCreds.password) {
    console.error('❌ PLJEC_EMAIL 또는 PLJEC_PASSWORD 환경변수가 없습니다.');
    process.exit(1);
  }
  if (!jiraCreds.email || !jiraCreds.password) {
    console.error('❌ JIRA_EMAIL 또는 JIRA_PASSWORD 환경변수가 없습니다.');
    process.exit(1);
  }

  console.log('🔄 근태 자동화 시작...');
  console.log(`📅 날짜: ${new Date().toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul' })}`);

  // GitHub 예약 실행은 몇 시간씩 늦어질 수 있음.
  // 18시 이전(KST)에 예약 실행이 시작됐다면 '다음 날'로 밀린 실행이므로
  // 엉뚱한 날짜의 근태를 기록하지 않도록 중단.
  const kstHour = Number(new Date().toLocaleString('en-US', { timeZone: 'Asia/Seoul', hour: '2-digit', hour12: false })) % 24;
  if (process.env.GITHUB_EVENT_NAME === 'schedule' && kstHour < 18) {
    console.error(`❌ 예약 실행이 지연되어 KST ${kstHour}시에 시작되었습니다. 날짜가 어긋날 수 있어 중단합니다.`);
    console.error('   필요하면 Actions에서 수동 실행(Run workflow)하세요.');
    process.exit(1);
  }

  try {
    // STEP 1: PLJEC에서 출퇴근 시간 가져오기
    console.log('\n📍 PLJEC에서 출퇴근 시간 가져오는 중...');
    const attendance = await getPljekAttendance(pljecCreds);
    console.log(`✅ 출근: ${attendance.clockIn} / 퇴근: ${attendance.clockOut}${attendance.clockOutAssumed ? ' (임의 시간)' : ''}`);

    // STEP 2: Jira Timetracker에 Log Work 입력
    console.log('\n📝 Jira에 worklog 입력 중...');
    const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' }); // YYYY-MM-DD

    await logWorkToJira(jiraCreds, {
      date:             today,
      startTime:        attendance.clockIn,
      endTime:          attendance.clockOut,
      issue,
      worklogAttribute
    });

    console.log('\n✅ 완료!');
    console.log(`   이슈: ${issue}`);
    console.log(`   출근: ${attendance.clockIn} → 퇴근: ${attendance.clockOut}`);
    process.exit(0);

  } catch (err) {
    console.error('\n❌ 오류 발생:', err.message);
    // 스크린샷이 있으면 경로 출력
    if (fs.existsSync('data/debug_pljec.png'))  console.error('   📸 data/debug_pljec.png 확인');
    if (fs.existsSync('data/debug_jira.png'))   console.error('   📸 data/debug_jira.png 확인');
    process.exit(1);
  }
}

main();
