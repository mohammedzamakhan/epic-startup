import { type ActionFunctionArgs } from 'react-router'
import { notifyDueExpiryAlerts } from '#app/utils/customer-apps/expiry-alerts.server.ts'
import { pruneOldTaps } from '#app/utils/customer-apps/invites.server.ts'
import { refreshDueStoreHealth } from '#app/utils/customer-apps/store-health.server.ts'
import { requireInternalCommandAuth } from '#app/utils/internal-command-auth.server.ts'

/**
 * Daily (jobs-cron, shares the `0 3 * * *` trigger): reads the stores of each
 * customer app that is due (at most once a day per app; a store that cannot
 * be reached keeps its last known state), then sends the developer account
 * expiry alerts (30 and 7 days before, and on expiry, once each; a bounded
 * number per run) and drops tap counts older than the retention window. `INTERNAL_COMMAND_TOKEN`.
 * Counts only.
 */
export async function action({ request }: ActionFunctionArgs) {
	await requireInternalCommandAuth(request)
	if (request.method !== 'POST') {
		return new Response('Method Not Allowed', { status: 405 })
	}
	const health = await refreshDueStoreHealth()
	// Pruning is one statement: before the alerts, whose work is bounded per
	// run, so it never waits behind them.
	const taps = await pruneOldTaps()
	const alerts = await notifyDueExpiryAlerts()
	return Response.json({
		// A failed email is retried on the next run, but this run did not
		// deliver it: not a success.
		success:
			health.failed === 0 && alerts.failed === 0 && alerts.sendFailed === 0,
		health,
		alerts,
		taps,
		timestamp: new Date().toISOString(),
	})
}
