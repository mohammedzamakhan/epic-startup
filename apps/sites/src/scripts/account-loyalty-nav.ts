import { getAccessToken } from '~/lib/client-auth'
import { loadWallet } from '~/lib/loyalty-wallet'

/**
 * The Rewards link is hidden until the signed-in customer's region confirms
 * loyalty is on for this organization (the flag lives in the control plane, so
 * Sites cannot know it at render time and must not guess). A failure of any
 * kind leaves the link hidden.
 */
export async function revealRewardsNav() {
	const item = document.querySelector<HTMLElement>('[data-loyalty-nav]')
	if (!item || !item.hidden || !getAccessToken()) return
	try {
		const result = await loadWallet()
		if (result.kind === 'ok') item.hidden = false
	} catch {
		// Offline, or no node for this region: keep it hidden.
	}
}

if (typeof document !== 'undefined') void revealRewardsNav()
