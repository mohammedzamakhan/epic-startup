import { Trans, useLingui } from '@lingui/react/macro'
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from '@repo/ui/card'
import { Switch } from '@repo/ui/switch'
import { useFetcher } from 'react-router'

export type ReportEmailRow = {
	scheduleId: string
	title: string | null
	builtIn: string | null
	cadence: string
	subscribed: boolean
}

/**
 * Settings, Notifications: "Report emails" (#121). Lists the scheduled
 * reports that email this member, each with an Unsubscribe switch. The same
 * switch is the one-click link in each email.
 */
export function ReportEmailsCard({
	orgSlug,
	schedules,
}: {
	orgSlug: string
	schedules: ReportEmailRow[]
}) {
	const { t } = useLingui()
	const fetcher = useFetcher<{ ok: boolean }>()
	const action = `/${orgSlug}/reports/email-preferences`
	const send = (body: Record<string, unknown>) =>
		void fetcher.submit(body as never, {
			method: 'post',
			encType: 'application/json',
			action,
		})
	const cadence = (value: string) =>
		value === 'daily' ? t`daily` : value === 'weekly' ? t`weekly` : t`monthly`
	return (
		<Card data-testid="report-emails-card">
			<CardHeader>
				<CardTitle>
					<Trans>Report emails</Trans>
				</CardTitle>
				<CardDescription>
					<Trans>
						Scheduled reports that are emailed to you. Every email also has a
						one-click unsubscribe link.
					</Trans>
				</CardDescription>
			</CardHeader>
			<CardContent className="flex flex-col gap-3">
				{schedules.map((row) => (
					<label
						key={row.scheduleId}
						className="flex items-center justify-between gap-3 text-sm"
					>
						<span
							id={`report-email-title-${row.scheduleId}`}
							className="min-w-0 flex-1 wrap-anywhere"
						>
							{row.builtIn ? t`Daily summary` : (row.title ?? t`Report`)}{' '}
							<span className="text-muted-foreground">
								({cadence(row.cadence)})
							</span>
						</span>
						<Switch
							checked={row.subscribed}
							onCheckedChange={(next) =>
								send({
									intent: 'schedule',
									scheduleId: row.scheduleId,
									subscribed: next,
								})
							}
							aria-labelledby={`report-email-title-${row.scheduleId}`}
							data-testid={`report-email-${row.scheduleId}`}
						/>
					</label>
				))}
			</CardContent>
		</Card>
	)
}
