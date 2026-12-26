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
const ATTENDANCE_GUIDE_IMAGE = 'https://raw.githubusercontent.com/jorsen/sovereign/main/public/guide/attendance-guide.png?v=7';
const BOSS_LIST = SCANNABLE_BOSSES.map((b) => b.boss).join(' · ');

// The picture is the guide (steps in English and the four other
// languages, drawn by make-attendance-infographic.js): it's re-posted after
// every boss post, so no text beyond the title and the boss list.
const ATTENDANCE_GUIDE = {
  embeds: [
    {
      title: ATTENDANCE_GUIDE_TITLE,
      color: 0xf59e0b,
      image: { url: ATTENDANCE_GUIDE_IMAGE },
      footer: { text: `Bosses: ${BOSS_LIST}` },
    },
  ],
};

module.exports = { ATTENDANCE_GUIDE, ATTENDANCE_GUIDE_TITLE };
