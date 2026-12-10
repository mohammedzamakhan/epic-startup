import { msg, Trans } from '@lingui/macro'
import { useLingui } from '@lingui/react'
import {
	LOYALTY_EXPIRY_NOTICE_DAYS,
	LOYALTY_MAX_BALANCE,
	type LoyaltyAudienceFilter,
} from '@repo/common/loyalty'
import { Input } from '@repo/ui/input'
import { Label } from '@repo/ui/label'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@repo/ui/select'

const ANY = 'any'

export type LoyaltyTierOption = { id: string; name: string }

interface LoyaltyTriggerSettingsProps {
	triggerType: string
	config: Record<string, unknown>
	onChange: (key: string, value: unknown) => void
	/**
	 * The program's tiers; the tier picker is hidden when there are none.
	 * `undefined` when they could not be read: a saved tier is then shown as
	 * saved, never as removed.
	 */
	tiers?: ReadonlyArray<LoyaltyTierOption>
}

/** A whole number of points from the field, or `undefined` when it is empty. */
function readCount(value: string, min: number): number | undefined {
	if (value.trim() === '') return undefined
	const n = Math.floor(Number(value))
	if (!Number.isFinite(n)) return undefined
	return Math.min(Math.max(n, min), LOYALTY_MAX_BALANCE)
}

function standingOf(config: Record<string, unknown>): LoyaltyAudienceFilter {
	const value = config.loyaltyAudience
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as LoyaltyAudienceFilter)
		: {}
}

/**
 * Who a loyalty trigger starts: a loyalty standing (tier, balance range,
 * lifetime points), and for expiring points the notice to start at and the
 * points about to lapse. Every field is optional; empty means everyone.
 */
export function LoyaltyTriggerSettings({
	triggerType,
	config,
	onChange,
	tiers: tierOptions,
}: LoyaltyTriggerSettingsProps) {
	const tiersKnown = tierOptions !== undefined
	const tiers = tierOptions ?? []
	const { _ } = useLingui()
	const standing = standingOf(config)
	const setStanding = (key: keyof LoyaltyAudienceFilter, value: unknown) => {
		const next: Record<string, unknown> = { ...standing, [key]: value }
		if (value === undefined) delete next[key]
		onChange('loyaltyAudience', next)
	}
	const tierId = standing.tierId ?? ANY
	const tierNames = new Map(tiers.map((tier) => [tier.id, tier.name]))
	const expiring = triggerType === 'loyalty_points_expiring'
	const noticeDays =
		typeof config.expiringNoticeDays === 'number'
			? String(config.expiringNoticeDays)
			: ANY
	const noticeLabel = (value: string) =>
		value === '30'
			? _(msg`30 days before`)
			: value === '7'
				? _(msg`7 days before`)
				: _(msg`The first notice (30 or 7 days before)`)

	return (
		<fieldset className="space-y-4">
			<legend className="text-xs font-medium">
				<Trans>Loyalty audience</Trans>
			</legend>
			<p className="text-muted-foreground text-[11px]">
				<Trans>
					Customers are checked when the event is processed, usually within a
					few minutes of it. Only those who match start this automation. Leave
					empty to start it for everyone.
				</Trans>
			</p>
			{tiers.length > 0 || standing.tierId ? (
				<div className="space-y-1.5">
					<Label htmlFor="loyaltyTier" className="text-xs font-medium">
						<Trans>Tier</Trans>
					</Label>
					<Select
						value={tierId}
						onValueChange={(value) =>
							setStanding(
								'tierId',
								value && value !== ANY ? String(value) : undefined,
							)
						}
					>
						<SelectTrigger id="loyaltyTier" className="h-11">
							<SelectValue>
								{tierId === ANY
									? _(msg`Any tier`)
									: (tierNames.get(tierId) ??
										(tiersKnown ? _(msg`A removed tier`) : _(msg`Saved tier`)))}
							</SelectValue>
						</SelectTrigger>
						<SelectContent>
							<SelectItem value={ANY}>
								<Trans>Any tier</Trans>
							</SelectItem>
							{tiers.map((tier) => (
								<SelectItem key={tier.id} value={tier.id}>
									{tier.name}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					{tiersKnown && tierId !== ANY && !tierNames.has(tierId) ? (
						<p className="text-destructive text-[11px]" role="alert">
							<Trans>
								This tier was removed, so the automation starts for nobody.
								Choose another tier.
							</Trans>
						</p>
					) : null}
				</div>
			) : null}
			<div className="grid grid-cols-2 gap-3">
				<div className="space-y-1.5">
					<Label htmlFor="loyaltyMinBalance" className="text-xs font-medium">
						<Trans>Lowest balance</Trans>
					</Label>
					<Input
						id="loyaltyMinBalance"
						type="number"
						inputMode="numeric"
						min={0}
						max={LOYALTY_MAX_BALANCE}
						step={1}
						value={standing.minBalance ?? ''}
						onChange={(e) =>
							setStanding('minBalance', readCount(e.target.value, 0))
						}
						className="h-11"
					/>
				</div>
				<div className="space-y-1.5">
					<Label htmlFor="loyaltyMaxBalance" className="text-xs font-medium">
						<Trans>Highest balance</Trans>
					</Label>
					<Input
						id="loyaltyMaxBalance"
						type="number"
						inputMode="numeric"
						min={0}
						max={LOYALTY_MAX_BALANCE}
						step={1}
						value={standing.maxBalance ?? ''}
						onChange={(e) =>
							setStanding('maxBalance', readCount(e.target.value, 0))
						}
						className="h-11"
					/>
				</div>
			</div>
			{standing.minBalance !== undefined &&
			standing.maxBalance !== undefined &&
			standing.minBalance > standing.maxBalance ? (
				<p className="text-destructive text-[11px]" role="alert">
					<Trans>The lowest balance cannot be above the highest.</Trans>
				</p>
			) : null}
			<div className="space-y-1.5">
				<Label htmlFor="loyaltyMinLifetime" className="text-xs font-medium">
					<Trans>At least this many points earned in total</Trans>
				</Label>
				<Input
					id="loyaltyMinLifetime"
					type="number"
					inputMode="numeric"
					min={0}
					max={LOYALTY_MAX_BALANCE}
					step={1}
					value={standing.minLifetimeEarned ?? ''}
					onChange={(e) =>
						setStanding('minLifetimeEarned', readCount(e.target.value, 0))
					}
					className="h-11"
				/>
			</div>
			{expiring ? (
				<>
					<div className="space-y-1.5">
						<Label htmlFor="expiringNoticeDays" className="text-xs font-medium">
							<Trans>Start at</Trans>
						</Label>
						<Select
							value={noticeDays}
							onValueChange={(value) =>
								onChange(
									'expiringNoticeDays',
									value && value !== ANY ? Number(value) : undefined,
								)
							}
						>
							<SelectTrigger id="expiringNoticeDays" className="h-11">
								<SelectValue>{noticeLabel(noticeDays)}</SelectValue>
							</SelectTrigger>
							<SelectContent>
								{[ANY, ...LOYALTY_EXPIRY_NOTICE_DAYS.map(String)].map(
									(value) => (
										<SelectItem key={value} value={value}>
											{noticeLabel(value)}
										</SelectItem>
									),
								)}
							</SelectContent>
						</Select>
					</div>
					<div className="space-y-1.5">
						<Label htmlFor="minExpiringPoints" className="text-xs font-medium">
							<Trans>At least this many points about to expire</Trans>
						</Label>
						<Input
							id="minExpiringPoints"
							type="number"
							inputMode="numeric"
							min={1}
							max={LOYALTY_MAX_BALANCE}
							step={1}
							value={
								typeof config.minExpiringPoints === 'number'
									? config.minExpiringPoints
									: ''
							}
							onChange={(e) =>
								onChange('minExpiringPoints', readCount(e.target.value, 1))
							}
							className="h-11"
						/>
					</div>
				</>
			) : null}
		</fieldset>
	)
}
