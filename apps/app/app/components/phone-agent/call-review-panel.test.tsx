// @vitest-environment jsdom

import { i18n } from '@lingui/core'
import { I18nProvider } from '@lingui/react'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type CallReview } from './call-data.ts'
import { CallReviewPanel, reviewVerdictOf } from './call-review-panel.tsx'

const review = (overrides: Partial<CallReview> = {}): CallReview => ({
	id: 'review_1',
	verdict: 'good',
	reasons: [],
	note: null,
	transcriptOffset: null,
	updatedAt: '2026-12-10T12:00:00.000Z',
	mine: false,
	...overrides,
})

function renderPanel(
	props: Partial<Parameters<typeof CallReviewPanel>[0]> = {},
) {
	const request = vi.fn()
	const onChanged = vi.fn()
	render(
		<I18nProvider i18n={i18n}>
			<CallReviewPanel
				callId="call_1"
				reviews={[]}
				canUpdate
				request={request}
				onChanged={onChanged}
				{...props}
			/>
		</I18nProvider>,
	)
	return { request: props.request ?? request, onChanged }
}

describe('CallReviewPanel', () => {
	beforeEach(() => {
		i18n.loadAndActivate({ locale: 'en', messages: {} })
	})

	afterEach(() => cleanup())

	it('needs a reason before saving a needs-work review', async () => {
		const user = userEvent.setup()
		const request = vi.fn().mockResolvedValue({
			review: review({
				id: 'mine',
				verdict: 'needs_improvement',
				reasons: ['too_slow_or_wordy'],
				note: 'Too long',
				mine: true,
			}),
		})
		const other = review({ id: 'other', note: 'Fine by me' })
		const { onChanged } = renderPanel({ request, reviews: [other] })

		const save = screen.getByRole('button', { name: 'Save review' })
		expect(save).toBeDisabled()
		await user.click(screen.getByRole('button', { name: /Needs work/ }))
		expect(screen.getByText('Choose at least one reason.')).toBeInTheDocument()
		expect(save).toBeDisabled()

		await user.click(screen.getByRole('button', { name: 'Too slow or wordy' }))
		await user.type(screen.getByLabelText('Note (optional)'), '  Too long ')
		await user.click(save)

		expect(request).toHaveBeenCalledWith('/call_1/review', {
			method: 'PUT',
			body: JSON.stringify({
				verdict: 'needs_improvement',
				reasons: ['too_slow_or_wordy'],
				note: 'Too long',
				transcriptOffset: null,
			}),
		})
		await waitFor(() => expect(onChanged).toHaveBeenCalled())
		expect(onChanged.mock.calls[0]![0].map((r: CallReview) => r.id)).toEqual([
			'mine',
			'other',
		])
		expect(screen.getByText('Review saved.')).toBeInTheDocument()
		expect(screen.getByText('Others: 1 handled well')).toBeInTheDocument()
		expect(screen.getByText('Fine by me')).toBeInTheDocument()
	})

	it('removes only my review and keeps the others', async () => {
		const user = userEvent.setup()
		const request = vi.fn().mockResolvedValue({ success: true })
		const mine = review({ id: 'mine', mine: true })
		const other = review({
			id: 'other',
			verdict: 'needs_improvement',
			reasons: ['other'],
		})
		const { onChanged } = renderPanel({ request, reviews: [mine, other] })

		expect(screen.getByRole('button', { name: 'Update review' })).toBeDisabled()
		await user.click(screen.getByRole('button', { name: 'Remove my review' }))
		expect(request).toHaveBeenCalledWith('/call_1/review', { method: 'DELETE' })
		await waitFor(() => expect(onChanged).toHaveBeenCalledWith([other]))
	})

	it('shows an error when saving fails and is read-only without update', async () => {
		const user = userEvent.setup()
		const request = vi.fn().mockRejectedValue(new Error('offline'))
		renderPanel({ request })
		await user.click(screen.getByRole('button', { name: /Handled well/ }))
		await user.click(screen.getByRole('button', { name: 'Save review' }))
		expect(await screen.findByRole('alert')).toHaveTextContent(
			'Could not save your review. Try again.',
		)
		cleanup()

		renderPanel({ canUpdate: false, reviews: [review({ mine: true })] })
		expect(screen.queryByRole('button', { name: /review/ })).toBeNull()
		expect(screen.getByText('You said: Handled well')).toBeInTheDocument()
	})

	it('rolls reviews up the way the list shows them', () => {
		expect(reviewVerdictOf([])).toBeNull()
		expect(reviewVerdictOf([review()])).toBe('good')
		expect(
			reviewVerdictOf([review(), review({ verdict: 'needs_improvement' })]),
		).toBe('needs_improvement')
	})
})
