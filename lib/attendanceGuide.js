// The "how to log a boss kill" guide kept as the newest message in the
// attendance channel(s): restickAttendanceGuide in lib/discordInteractions.js
// deletes the bot's previous copy and posts it again after every boss post
// the bot reads. Same five languages as the growth guide
// (discord-bot/growthGuide.js). Boss names are never translated.
const { SCANNABLE_BOSSES } = require('./bosses');

const ATTENDANCE_GUIDE_TITLE = '⚔️ How to Log a Boss Kill';
// Drawn by discord-bot/make-attendance-infographic.js, served from
// public/guide/ through GitHub (the repo is public). Bump ?v= after re-drawing it -- Discord caches
// embed images by URL.
const ATTENDANCE_GUIDE_IMAGE = 'https://raw.githubusercontent.com/jorsen/sovereign/main/public/guide/attendance-guide.png?v=6';
const BOSS_LIST = SCANNABLE_BOSSES.map((b) => b.boss).join(' · ');

// Kept short (it's re-posted after every boss post): three lines, the
// infographic as the tutorial, and one line in each other language.
const ATTENDANCE_GUIDE = {
  embeds: [
    {
      title: ATTENDANCE_GUIDE_TITLE,
      color: 0xf59e0b,
      image: { url: ATTENDANCE_GUIDE_IMAGE },
      description:
        '**1 battle screenshot + 1 loot list screenshot + the boss name**, in one message (`Kafka`, `RK`, `Ducas 88/96`, `115`…).\n' +
        'The bot replies with a **Review** 📝 — untick who wasn\'t there, ➕ add who\'s missing, then **Save** ✅.\n' +
        'Full screen, not cropped · one kill per message.\n\n' +
        '🇨🇳 战斗截图 + 战利品截图 + Boss 名字，发在同一条消息里。\n' +
        '🇯🇵 戦闘スクショ＋戦利品リスト＋ボス名を1つのメッセージで。\n' +
        '🇹🇭 ภาพการต่อสู้ + ภาพของดรอป + ชื่อบอส ในข้อความเดียว\n' +
        '🇻🇳 Ảnh trận đánh + ảnh vật phẩm + tên boss trong một tin nhắn.',
      footer: { text: `Bosses: ${BOSS_LIST}` },
    },
  ],
};

module.exports = { ATTENDANCE_GUIDE, ATTENDANCE_GUIDE_TITLE };
