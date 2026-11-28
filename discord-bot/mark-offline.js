// Shows the attendance channel as 🔴 "Bot PC offline" (channel name, topic
// and the guide's status line). Run by stop-all.bat / uninstall.bat right
// after the bot stops -- with no website on Vercel, nothing else notices.
// The bot turns it 🟢 again by itself within a minute of starting.
//   node mark-offline.js
require('dotenv').config({ path: require('path').join(__dirname, '.env') });
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

require('../lib/discordInteractions')
  .setAttendanceStatus(false)
  .then(() => console.log('Attendance channel marked offline.'))
  .catch((err) => {
    console.error('Could not mark the channel offline:', err.message);
    process.exitCode = 1;
  });
