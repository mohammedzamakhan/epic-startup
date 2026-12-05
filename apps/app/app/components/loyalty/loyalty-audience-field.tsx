import { msg, Trans } from '@lingui/macro'
import { useLingui } from '@lingui/react'
import { type LoyaltyAudienceFilter } from '@repo/common/loyalty'
import { Input } from '@repo/ui/input'
import { Label } from '@repo/ui/label'
import { useState, type ReactNode } from 'react'
import { SelectField } from '#app/components/staff/controls.tsx'

const ANY_TIER = 'any'

/**
 * Narrows a broadcast by loyalty standing. Posts plain form fields; the route
 * action turns them into the rule. It only narrows the consent-based audience,
 * never widens it.
 */
export function LoyaltyAudienceField({
	tiers,
	defaults,
}: {
	tiers: ReadonlyArray<{ id: string; name: string }>
	defaults?: LoyaltyAudienceFilter | null
}) {
	const { _ } = useLingui()
	const [tierId, setTierId] = useState(defaults?.tierId ?? ANY_TIER)
	return (
		<fieldset className="space-y-3" data-testid="loyalty-audience">
			<legend className="text-sm font-medium">
				<Trans>Loyalty audience</Trans>
			</legend>
			<p className="text-muted-foreground text-sm">
				<Trans>
					Only send to customers who match. Leave empty to send to everyone who
					agreed to hear from you.
				</Trans>
			</p>
			<input type="hidden" name="loyaltyAudience" value="1" />
			<input
				type="hidden"
				name="loyaltyTierId"
				value={tierId === ANY_TIER ? '' : tierId}
			/>
			{tiers.length > 0 ? (
				<SelectField
					label={<Trans>Tier</Trans>}
					value={tierId}
					onValueChange={setTierId}
					options={[
						{ value: ANY_TIER, label: _(msg`Any tier`) },
						...tiers.map((tier) => ({ value: tier.id, label: tier.name })),
					]}
				/>
			) : null}
			<div className="grid gap-3 sm:grid-cols-3">
				<NumberInput
					id="loyaltyMinBalance"
					label={<Trans>Minimum balance</Trans>}
					defaultValue={defaults?.minBalance}
				/>
				<NumberInput
					id="loyaltyMaxBalance"
					label={<Trans>Maximum balance</Trans>}
					defaultValue={defaults?.maxBalance}
				/>
				<NumberInput
					id="loyaltyMinLifetime"
					label={<Trans>Minimum lifetime earned</Trans>}
					defaultValue={defaults?.minLifetimeEarned}
				/>
			</div>
		</fieldset>
	)
}

function NumberInput({
	id,
	label,
	defaultValue,
}: {
	id: string
	label: ReactNode
	defaultValue?: number
}) {
	return (
		<div className="space-y-2">
			<Label htmlFor={id}>{label}</Label>
			<Input
				id={id}
				name={id}
				type="number"
				min={0}
				inputMode="numeric"
				defaultValue={defaultValue}
			/>
		</div>
	)
}
