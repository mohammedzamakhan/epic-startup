/**
 * Event dates on the website, in the event's own time zone and the
 * reader's language: "Tue, Nov 3 · 8:00 PM – 10:30 PM".
 */
export function formatOccurrence(
	occurrence: { startMs: number; endMs: number },
	timeZone: string,
	locale: string,
): string {
	try {
		const dayFormat = new Intl.DateTimeFormat(locale, {
			weekday: 'short',
			month: 'short',
			day: 'numeric',
			timeZone,
		})
		const time = new Intl.DateTimeFormat(locale, {
			hour: 'numeric',
			minute: '2-digit',
			timeZone,
		})
		const start = new Date(occurrence.startMs)
		const end = new Date(occurrence.endMs)
		const day = dayFormat.format(start)
		// An event that runs past midnight (in its own zone) names the end date.
		const endDay = dayFormat.format(end)
		return endDay === day
			? `${day} · ${time.format(start)} – ${time.format(end)}`
			: `${day} · ${time.format(start)} – ${endDay} · ${time.format(end)}`
	} catch {
		return new Date(occurrence.startMs).toISOString()
	}
}
