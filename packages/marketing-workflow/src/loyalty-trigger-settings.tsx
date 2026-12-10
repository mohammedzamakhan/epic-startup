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
import { useState, type ReactNode } from 'react'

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

/** A whole number of points from the text, `undefined` when empty, `null` when not one. */
function parseCount(text: string): number | undefined | null {
	const value = text.trim()
	if (value === '') return undefined
	return /^\d{1,9}$/.test(value) ? Number(value) : null
}

/**
 * The value an out-of-range or unfinished entry settles on when the field is
 * left: a number is rounded down and brought into range (`2.5` is 2, never
 * 25); text that is not a number falls back to what is saved.
 */
export function countOnBlur(
	text: string,
	min: number,
	saved: number | undefined,
): number | undefined {
	const value = text.trim()
	if (value === '') return undefined
	const n = Number(value)
	if (!Number.isFinite(n)) return saved
	return Math.min(Math.max(Math.floor(n), min), LOYALTY_MAX_BALANCE)
}

/**
 * A points field that keeps what the person types: an out-of-range or
 * unfinished value is marked invalid (and explained) instead of being
 * rewritten under the cursor, and is brought into range on blur.
 */
function CountField({
	id,
	label,
	value,
	min,
	onCommit,
	describedBy,
	invalid,
}: {
	id: string
	label: ReactNode
	value: number | undefined
	min: number
	onCommit: (value: number | undefined) => void
	/** Another message about this field (e.g. a range conflict). */
	describedBy?: string
	invalid?: boolean
}) {
	const [text, setText] = useState(value === undefined ? '' : String(value))
	const [committed, setCommitted] = useState(value)
	if (committed !== value) {
		// The value changed from outside (another field, undo): follow it.
		setCommitted(value)
		setText(value === undefined ? '' : String(value))
	}
	const parsed = parseCount(text)
	const outOfRange =
		parsed === null ||
		(parsed !== undefined && (parsed < min || parsed > LOYALTY_MAX_BALANCE))
	const errorId = `${id}-error`
	const commit = (next: number | undefined) => {
		setCommitted(next)
		onCommit(next)
	}
	return (
		<div className="space-y-1.5">
			<Label htmlFor={id} className="text-xs font-medium">
				{label}
			</Label>
			<Input
				id={id}
				type="text"
				inputMode="numeric"
				value={text}
				aria-invalid={outOfRange || invalid ? true : undefined}
				aria-describedby={
					[outOfRange ? errorId : null, invalid ? describedBy : null]
						.filter(Boolean)
						.join(' ') || undefined
				}
				onChange={(e) => {
					setText(e.target.value)
					const next = parseCount(e.target.value)
					if (
						next === undefined ||
						(next !== null && next >= min && next <= LOYALTY_MAX_BALANCE)
					) {
						commit(next)
					}
				}}
				onBlur={() => {
					if (!outOfRange) return
					const next = countOnBlur(text, min, committed)
					setText(next === undefined ? '' : String(next))
					if (next !== committed) commit(next)
				}}
				className="h-11"
			/>
			{outOfRange ? (
				<p id={errorId} className="text-destructive text-xs">
					<Trans>
						Enter a whole number from {min} to {LOYALTY_MAX_BALANCE}.
					</Trans>
				</p>
			) : null}
		</div>
	)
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
	const rangeConflict =
		standing.minBalance !== undefined &&
		standing.maxBalance !== undefined &&
		standing.minBalance > standing.maxBalance
	const tierNames = new Map(tiers.map((tier) => [tier.id, tier.name]))
	const tierRemoved = tiersKnown && tierId !== ANY && !tierNames.has(tierId)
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
			<p className="text-muted-foreground text-xs">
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
						<SelectTrigger
							id="loyaltyTier"
							className="h-11"
							aria-invalid={tierRemoved ? true : undefined}
							aria-describedby={tierRemoved ? 'loyaltyTierError' : undefined}
						>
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
					{tierRemoved ? (
						<p
							id="loyaltyTierError"
							className="text-destructive text-xs"
							role="alert"
						>
							<Trans>
								This tier was removed, so the automation starts for nobody.
								Choose another tier.
							</Trans>
						</p>
					) : null}
				</div>
			) : null}
			<div className="grid grid-cols-2 gap-3">
				<CountField
					id="loyaltyMinBalance"
					label={<Trans>Lowest balance</Trans>}
					value={standing.minBalance}
					min={0}
					onCommit={(value) => setStanding('minBalance', value)}
					describedBy="loyaltyBalanceRangeError"
					invalid={rangeConflict}
				/>
				<CountField
					id="loyaltyMaxBalance"
					label={<Trans>Highest balance</Trans>}
					value={standing.maxBalance}
					min={0}
					onCommit={(value) => setStanding('maxBalance', value)}
					describedBy="loyaltyBalanceRangeError"
					invalid={rangeConflict}
				/>
			</div>
			{rangeConflict ? (
				<p
					id="loyaltyBalanceRangeError"
					className="text-destructive text-xs"
					role="alert"
				>
					<Trans>The lowest balance cannot be above the highest.</Trans>
				</p>
			) : null}
			<CountField
				id="loyaltyMinLifetime"
				label={<Trans>At least this many points earned in total</Trans>}
				value={standing.minLifetimeEarned}
				min={0}
				onCommit={(value) => setStanding('minLifetimeEarned', value)}
			/>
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
					<CountField
						id="minExpiringPoints"
						label={<Trans>At least this many points about to expire</Trans>}
						value={
							typeof config.minExpiringPoints === 'number'
								? config.minExpiringPoints
								: undefined
						}
						min={1}
						onCommit={(value) => onChange('minExpiringPoints', value)}
					/>
				</>
			) : null}
		</fieldset>
	)
}
