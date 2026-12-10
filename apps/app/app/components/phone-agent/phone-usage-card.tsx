import { Trans, msg } from '@lingui/macro'
import { useLingui } from '@lingui/react'
import { formatMinor } from '@repo/common/money-format'
import { Card, CardContent } from '@repo/ui/card'
import { Progress } from '@repo/ui/progress'
import { useId } from 'react'
import { type PhoneUsageView } from '#app/utils/phone-agent/usage.server.ts'
import { useVerticalLabels } from './vertical-labels.ts'

type Scope = { id: string; name: string }

/**
 * This month's AI answering minutes against what the plan includes, with the
 * estimated cost of extra minutes and where the month is heading. Counts only:
 * the figures come from the region without caller numbers or transcripts.
 */
export function PhoneUsageCard({
	usage,
	scopes,
}: {
	usage: PhoneUsageView
	scopes: readonly Scope[]
}) {
	const { _, i18n } = useLingui()
	const headingId = useId()
	const scopeLabels = useVerticalLabels().scope
	const money = (minor: number) =>
		formatMinor(minor, usage.currency, i18n.locale)
	const number = (value: number) => i18n.number(value)
	const used = number(usage.minutesUsed)
	const included = number(usage.minutesIncluded)
	const projected = number(usage.projectedMinutes)
	const extra = number(usage.minutesExtra)
	const rate = money(usage.extraMinuteMinor)
	const cost = money(usage.estimatedCostMinor)
	const projectedCost = money(usage.projectedCostMinor)
	const resets = i18n.date(new Date(usage.resetsAt), {
		month: 'long',
		day: 'numeric',
		timeZone: 'UTC',
	})
	const percent =
		usage.percentUsed === null ? null : Math.round(usage.percentUsed * 100)
	const over = usage.minutesExtra > 0
	const scopeName = (key: string) =>
		scopes.find((scope) => scope.id === key)?.name ?? scopeLabels?.unknown

	return (
		<Card role="region" aria-labelledby={headingId}>
			<CardContent className="flex flex-col gap-4">
				<div className="flex flex-wrap items-baseline justify-between gap-2">
					<h2 id={headingId} className="text-base font-semibold">
						<Trans>Usage this month</Trans>
					</h2>
					<p className="text-muted-foreground text-xs">
						{usage.final ? (
							<Trans>Final for the month</Trans>
						) : (
							<Trans>Estimate · resets {resets}</Trans>
						)}
					</p>
				</div>

				<div className="flex flex-col gap-2">
					<p className="text-sm">
						<span className="text-2xl font-semibold tabular-nums">{used}</span>{' '}
						{usage.minutesIncluded > 0 ? (
							<Trans>of {included} included minutes</Trans>
						) : (
							<Trans>minutes (your plan includes none)</Trans>
						)}
					</p>
					{percent !== null ? (
						<Progress
							value={Math.min(100, percent)}
							aria-label={_(msg`Included minutes used`)}
							getAriaValueText={() => _(msg`${percent}% of included minutes`)}
						/>
					) : null}
				</div>

				<dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-3">
					<div className="flex flex-col gap-0.5">
						<dt className="text-muted-foreground text-xs">
							<Trans>Calls</Trans>
						</dt>
						<dd className="font-medium tabular-nums">{number(usage.calls)}</dd>
					</div>
					<div className="flex flex-col gap-0.5">
						<dt className="text-muted-foreground text-xs">
							<Trans>Extra minutes so far</Trans>
						</dt>
						<dd className="font-medium tabular-nums">
							{over ? (
								<Trans>
									{extra} · {cost}
								</Trans>
							) : (
								<Trans>None</Trans>
							)}
						</dd>
					</div>
					{!usage.final ? (
						<div className="flex flex-col gap-0.5">
							<dt className="text-muted-foreground text-xs">
								<Trans>At this pace</Trans>
							</dt>
							<dd className="font-medium tabular-nums">
								{usage.projectedExtraMinutes > 0 ? (
									<Trans>
										{projected} minutes · about {projectedCost}
									</Trans>
								) : (
									<Trans>{projected} minutes, within your plan</Trans>
								)}
							</dd>
						</div>
					) : null}
				</dl>

				{scopeLabels && usage.locations.length > 1 ? (
					<div className="flex flex-col gap-1.5 border-t pt-3">
						<h3 className="text-xs font-medium">{scopeLabels.label}</h3>
						<ul className="flex flex-col gap-1 text-sm">
							{usage.locations.map((location) => {
								const minutes = number(location.minutes)
								return (
									<li
										key={location.locationKey}
										className="flex justify-between gap-3"
									>
										<span className="truncate">
											{scopeName(location.locationKey)}
										</span>
										<span className="text-muted-foreground tabular-nums">
											<Trans>{minutes} min</Trans>
										</span>
									</li>
								)
							})}
						</ul>
					</div>
				) : null}

				<p className="text-muted-foreground text-xs">
					<Trans>
						Minutes past what your plan includes cost {rate} each. Minutes are
						rounded up, and test calls from the browser are free.
					</Trans>
				</p>
			</CardContent>
		</Card>
	)
}
