import { useEffect, useMemo, useState } from 'react'
import { AppState } from 'react-native'
import { useAppSnapshot } from '../app/use-app'
import { LoyaltyClient, type LoyaltyWallet } from './loyalty-client'

export type LoyaltyState =
	| { kind: 'loading' }
	| { kind: 'unavailable' }
	| { kind: 'ready'; wallet: LoyaltyWallet }

/**
 * The signed-in customer's wallet. Anything that stops it loading (the program
 * is off, an older node, no network) hides the card: the wallet is never
 * needed to use the app.
 */
export function useLoyaltyWallet(): LoyaltyState {
	const { session, isSignedIn } = useAppSnapshot()
	const client = useMemo(
		() => (session && isSignedIn ? new LoyaltyClient(session) : null),
		[session, isSignedIn],
	)
	const [state, setState] = useState<LoyaltyState>({ kind: 'loading' })

	useEffect(() => {
		if (!client) {
			setState({ kind: 'unavailable' })
			return
		}
		let current = true
		const load = () =>
			client
				.wallet()
				.then((wallet) => {
					if (current) {
						setState(
							wallet ? { kind: 'ready', wallet } : { kind: 'unavailable' },
						)
					}
				})
				.catch(() => {
					if (current) setState({ kind: 'unavailable' })
				})
		setState({ kind: 'loading' })
		void load()
		// Points change while the app is in the background (a visit, a redemption
		// the shop confirmed): read them again when the app returns.
		const subscription = AppState.addEventListener('change', (status) => {
			if (status === 'active') void load()
		})
		return () => {
			current = false
			subscription.remove()
		}
	}, [client])

	return state
}
