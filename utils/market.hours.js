// US stock market session check, without any network call.
//
// Regular trading is 09:30-16:00 America/New_York, Monday to Friday. The window here runs
// to 16:45 so a check shortly after the close still sees the closing price (the Vercel
// end-of-day sweep at 20:30 UTC is 16:30 New York time in summer). Using the New York
// time zone makes daylight saving time automatic.
//
// Exchange holidays are not modelled: on a holiday the quote is the previous close, so a
// check cannot fire a wrong alert; it only spends a few quotes.

const OPEN_MINUTE = 9 * 60 + 30;
const CHECK_UNTIL_MINUTE = 16 * 60 + 45;

const formatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function newYorkClock(now) {
  const parts = Object.fromEntries(formatter.formatToParts(now).map((part) => [part.type, part.value]));
  return {
    weekday: parts.weekday,
    minuteOfDay: Number(parts.hour) * 60 + Number(parts.minute),
    label: `${parts.weekday} ${parts.hour}:${parts.minute} New York`,
  };
}

// Returns { open, reason, newYorkTime, minutesLeft }; reason is null when open, otherwise
// 'weekend', 'before_open' or 'after_close'. minutesLeft is the time left in the check
// window (0 when closed).
function getUsMarketSession(now = new Date()) {
  const clock = newYorkClock(now);
  let reason = null;

  if (clock.weekday === 'Sat' || clock.weekday === 'Sun') reason = 'weekend';
  else if (clock.minuteOfDay < OPEN_MINUTE) reason = 'before_open';
  else if (clock.minuteOfDay >= CHECK_UNTIL_MINUTE) reason = 'after_close';

  const open = reason === null;
  return {
    open,
    reason,
    newYorkTime: clock.label,
    minutesLeft: open ? CHECK_UNTIL_MINUTE - clock.minuteOfDay : 0,
  };
}

module.exports = { getUsMarketSession };
