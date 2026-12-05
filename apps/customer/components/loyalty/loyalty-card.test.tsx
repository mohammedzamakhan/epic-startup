import { screen, waitFor } from '@testing-library/react-native'
import { ProfileScreen } from '../profile/profile-screen'
import {
	makeApp,
	ORGANIZATION,
	PROFILE,
	renderWithStore,
	SIGNED_IN,
} from '@/test/app-harness'

const WALLET = {
	wallet: {
		program: { status: 'active', unitLabel: 'points' },
		balance: 120,
		lifetimeEarned: 300,
		redemptions: [
			{
				id: 'r1',
				rewardId: 'w1',
				rewardName: 'Free coffee',
				points: 50,
				state: 'held',
			},
		],
		tier: {
			current: { name: 'Silver', multiplierBp: 15000 },
			next: { name: 'Gold', threshold: 500, pointsToGo: 200 },
		},
		expiry: null,
	},
}

async function profile(routes: Parameters<typeof makeApp>[0]) {
	const app = makeApp(
		{
			'/resources/sites': { json: ORGANIZATION },
			'/auth/me': { json: PROFILE },
			...routes,
		},
		{ tokens: SIGNED_IN },
	)
	await app.store.start()
	await waitFor(() =>
		expect(app.store.getSnapshot().profileStatus).toBe('loaded'),
	)
	renderWithStore(app.store, <ProfileScreen />)
	return app
}

describe('LoyaltyCard', () => {
	it('shows the balance, tier and held rewards', async () => {
		await profile({ '/loyalty/wallet': { json: WALLET } })
		expect(await screen.findByText('120 points')).toBeTruthy()
		expect(screen.getByText('Tier: Silver')).toBeTruthy()
		expect(screen.getByText('200 more to reach Gold')).toBeTruthy()
		expect(screen.getByText('Free coffee (50)')).toBeTruthy()
	})

	it('shows nothing when loyalty is off', async () => {
		await profile({
			'/loyalty/wallet': {
				status: 404,
				raw: '{"error":"loyalty_unavailable"}',
			},
		})
		await screen.findByText('Your profile')
		expect(screen.queryByTestId('loyalty-card')).toBeNull()
	})
})
