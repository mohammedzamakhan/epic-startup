// @vitest-environment jsdom

import { i18n } from '@lingui/core'
import { I18nProvider } from '@lingui/react'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type CallReview } from './call-data.ts'
import { CallReviewPanel } from './call-review-panel.tsx'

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
	return { onChanged }
}

describe('CallReviewPanel', () => {
	beforeEach(() => {
		i18n.loadAndActivate({ locale: 'en', messages: {} })
	})

	afterEach(() => cleanup())

	it('needs a reason, then saves and takes the set tenant-api answers', async () => {
		const user = userEvent.setup()
		const mine = review({
			id: 'mine',
			verdict: 'needs_improvement',
			reasons: ['too_slow_or_wordy'],
			note: 'Too long',
			mine: true,
		})
		// Someone else reviewed while the sheet was open: the answer has them too.
		const newcomer = review({ id: 'newcomer', verdict: 'needs_improvement' })
		const request = vi.fn().mockResolvedValue({
			success: true,
			reviews: [mine, newcomer],
			reviewVerdict: 'needs_improvement',
		})
		const { onChanged } = renderPanel({ request, reviews: [] })

		const save = screen.getByRole('button', { name: 'Save review' })
		expect(save).toHaveAttribute('aria-disabled', 'true')
		await user.click(save)
		expect(request).not.toHaveBeenCalled()
		await user.click(screen.getByRole('button', { name: /Needs work/ }))
		expect(screen.getByText('Choose at least one reason.')).toBeInTheDocument()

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
		await waitFor(() =>
			expect(onChanged).toHaveBeenCalledWith({
				reviews: [mine, newcomer],
				reviewVerdict: 'needs_improvement',
			}),
		)
		expect(screen.getByRole('status')).toHaveTextContent('Review saved.')
	})

	it('removes my review, announces it and keeps focus in the panel', async () => {
		const user = userEvent.setup()
		const other = review({ id: 'other', verdict: 'needs_improvement' })
		const request = vi.fn().mockResolvedValue({
			success: true,
			reviews: [other],
			reviewVerdict: 'needs_improvement',
		})
		const { onChanged } = renderPanel({
			request,
			reviews: [review({ id: 'mine', mine: true }), other],
		})

		await user.click(screen.getByRole('button', { name: 'Remove my review' }))
		expect(request).toHaveBeenCalledWith('/call_1/review', { method: 'DELETE' })
		await waitFor(() => expect(onChanged).toHaveBeenCalled())
		expect(screen.getByRole('status')).toHaveTextContent('Review removed.')
		expect(
			screen.getByRole('heading', { name: 'How did the agent do?' }),
		).toHaveFocus()
	})

	it('sends one request at a time and freezes the review while it saves', async () => {
		const user = userEvent.setup()
		let answer: (value: unknown) => void = () => {}
		const request = vi.fn(() => new Promise((resolve) => (answer = resolve)))
		renderPanel({ request })
		await user.click(screen.getByRole('button', { name: /Handled well/ }))
		const save = screen.getByRole('button', { name: 'Save review' })
		await user.dblClick(save)
		expect(request).toHaveBeenCalledTimes(1)
		expect(screen.getByLabelText('Note (optional)')).toHaveAttribute('readonly')
		expect(screen.getByRole('button', { name: /Needs work/ })).toBeDisabled()
		expect(save).toHaveFocus()
		answer({
			success: true,
			reviews: [review({ id: 'mine', mine: true })],
			reviewVerdict: 'good',
		})
		await waitFor(() =>
			expect(screen.getByLabelText('Note (optional)')).not.toHaveAttribute(
				'readonly',
			),
		)
	})

	it('lets people who can delete calls remove another member’s review', async () => {
		const user = userEvent.setup()
		const request = vi
			.fn()
			.mockResolvedValue({ success: true, reviews: [], reviewVerdict: null })
		const { onChanged } = renderPanel({
			request,
			canDelete: true,
			reviews: [review({ id: 'gone', verdict: 'needs_improvement' })],
		})
		await user.click(screen.getByRole('button', { name: 'Remove this review' }))
		expect(request).toHaveBeenCalledWith('/call_1/reviews/gone', {
			method: 'DELETE',
		})
		await waitFor(() =>
			expect(onChanged).toHaveBeenCalledWith(
				{ reviews: [], reviewVerdict: null },
				'gone',
			),
		)
	})

	it('summarizes the others with plurals and shows no remove without delete', () => {
		renderPanel({
			reviews: [
				review({ id: 'a' }),
				review({ id: 'b' }),
				review({ id: 'c', verdict: 'needs_improvement', note: 'Slow' }),
			],
		})
		expect(
			screen.getByText(
				'Others: 2 said it was handled well and 1 said it needs work',
			),
		).toBeInTheDocument()
		expect(screen.getByText('Slow')).toBeInTheDocument()
		expect(
			screen.queryByRole('button', { name: 'Remove this review' }),
		).toBeNull()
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
})
