import { MAX_OPERATOR_DEVICES, expoPushTokenSchema } from '@repo/common/push'
import { and, db, desc, eq, inArray, OperatorPushDevice } from '@repo/database'
import { z } from 'zod'

export const registerOperatorDeviceSchema = z.strictObject({
	token: expoPushTokenSchema,
	platform: z.enum(['ios', 'android']),
	locale: z.string().trim().min(2).max(16).default('en'),
	deviceName: z.string().trim().min(1).max(80).optional(),
	appVersion: z.string().trim().min(1).max(40).optional(),
})
export type RegisterOperatorDeviceInput = z.infer<
	typeof registerOperatorDeviceSchema
>

/**
 * Registers (or re-registers) a phone for the member. The token is unique: a
 * different member signing in on the same phone takes it over, so the previous
 * member stops getting pushes there. The oldest devices beyond the limit go.
 */
export async function registerOperatorDevice(
	userId: string,
	input: RegisterOperatorDeviceInput,
	now = new Date(),
): Promise<{ id: string; movedFromUserId: string | null }> {
	const [previous] = await db
		.select({ userId: OperatorPushDevice.userId })
		.from(OperatorPushDevice)
		.where(eq(OperatorPushDevice.token, input.token))
		.limit(1)
	const [device] = await db
		.insert(OperatorPushDevice)
		.values({
			userId,
			token: input.token,
			platform: input.platform,
			locale: input.locale,
			deviceName: input.deviceName ?? null,
			appVersion: input.appVersion ?? null,
			createdAt: now,
			lastSeenAt: now,
		})
		.onConflictDoUpdate({
			target: OperatorPushDevice.token,
			set: {
				userId,
				platform: input.platform,
				locale: input.locale,
				deviceName: input.deviceName ?? null,
				appVersion: input.appVersion ?? null,
				lastSeenAt: now,
			},
		})
		.returning({ id: OperatorPushDevice.id })
	const mine = await db
		.select({ id: OperatorPushDevice.id })
		.from(OperatorPushDevice)
		.where(eq(OperatorPushDevice.userId, userId))
		.orderBy(desc(OperatorPushDevice.lastSeenAt), desc(OperatorPushDevice.id))
	const extra = mine.slice(MAX_OPERATOR_DEVICES).map((row) => row.id)
	if (extra.length > 0) {
		await db
			.delete(OperatorPushDevice)
			.where(inArray(OperatorPushDevice.id, extra))
	}
	return {
		id: device!.id,
		movedFromUserId:
			previous && previous.userId !== userId ? previous.userId : null,
	}
}

export async function listOperatorDevices(userId: string) {
	return db
		.select({
			id: OperatorPushDevice.id,
			platform: OperatorPushDevice.platform,
			deviceName: OperatorPushDevice.deviceName,
			appVersion: OperatorPushDevice.appVersion,
			createdAt: OperatorPushDevice.createdAt,
			lastSeenAt: OperatorPushDevice.lastSeenAt,
		})
		.from(OperatorPushDevice)
		.where(eq(OperatorPushDevice.userId, userId))
		.orderBy(desc(OperatorPushDevice.lastSeenAt))
}

/** Removes the member's own device by id or token (sign out, or Remove). */
export async function removeOperatorDevice(
	userId: string,
	which: { deviceId?: string; token?: string },
): Promise<number> {
	const target = which.deviceId
		? eq(OperatorPushDevice.id, which.deviceId)
		: which.token
			? eq(OperatorPushDevice.token, which.token)
			: null
	if (!target) return 0
	const removed = await db
		.delete(OperatorPushDevice)
		.where(and(eq(OperatorPushDevice.userId, userId), target))
		.returning({ id: OperatorPushDevice.id })
	return removed.length
}
