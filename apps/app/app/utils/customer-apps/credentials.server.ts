import {
	type CredentialStatus,
	credentialStatuses,
	type CustomerAppCredentialKind,
	parseCredentialUpload,
	pkcs8PrivateKeyBytes,
} from '@repo/common/customer-app'
import { and, CustomerApp, CustomerAppCredential, db, eq } from '@repo/database'
import { decryptAsync, encryptAsync, getEncryptionKey } from '@repo/security'

/**
 * Push credentials of one app: the APNs key and the Firebase service account.
 *
 * Write-only. `ciphertext` is encrypted with INTEGRATION_ENCRYPTION_KEY (the
 * integration pattern) and is selected by exactly one function here,
 * `checkStoredCredential`, which proves the blob still decrypts and parses and
 * answers a boolean. No loader, route or API returns it; every reader of
 * "what is set" goes through `listCredentialStatuses`, which never selects it.
 */

/**
 * INTEGRATION_ENCRYPTION_KEY is missing or malformed: a configuration problem,
 * not a missing or damaged credential. The message names no secret.
 */
export class CredentialKeyUnavailableError extends Error {
	constructor() {
		super('encryption_unavailable')
		this.name = 'CredentialKeyUnavailableError'
	}
}

function key() {
	try {
		return getEncryptionKey('INTEGRATION_ENCRYPTION_KEY')
	} catch {
		throw new CredentialKeyUnavailableError()
	}
}

/**
 * Whether the key in a parsed credential imports as its kind needs: a P-256
 * EC key for APNs, an RSA key for FCM. The shape checks in
 * `parseCredentialUpload` cannot tell a real key from a blob that only looks
 * like one. Local only: no provider request.
 */
export async function importsAsKey(
	kind: CustomerAppCredentialKind,
	secret: string,
): Promise<boolean> {
	try {
		const parsed = JSON.parse(secret) as { key?: string; private_key?: string }
		const der = pkcs8PrivateKeyBytes(
			(kind === 'apns' ? parsed.key : parsed.private_key) ?? '',
		)
		if (!der) return false
		await crypto.subtle.importKey(
			'pkcs8',
			der,
			kind === 'apns'
				? { name: 'ECDSA', namedCurve: 'P-256' }
				: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
			false,
			['sign'],
		)
		return true
	} catch {
		return false
	}
}

const NOT_A_KEY: Record<CustomerAppCredentialKind, string> = {
	apns: 'This is not an APNs .p8 key',
	fcm: 'This is not a Firebase service account file',
}

export type UploadResult =
	| { ok: true; status: CredentialStatus }
	| { ok: false; code: 'invalid' | 'not_found'; message: string }

export async function storeCredential(input: {
	appId: string
	kind: CustomerAppCredentialKind
	payload: unknown
	uploadedById: string | null
}): Promise<UploadResult> {
	const parsed = parseCredentialUpload(input.kind, input.payload)
	if (!parsed.ok) return { ok: false, code: 'invalid', message: parsed.message }
	if (!(await importsAsKey(input.kind, parsed.secret))) {
		return { ok: false, code: 'invalid', message: NOT_A_KEY[input.kind] }
	}
	const [app] = await db
		.select({ id: CustomerApp.id })
		.from(CustomerApp)
		.where(eq(CustomerApp.id, input.appId))
		.limit(1)
	if (!app) return { ok: false, code: 'not_found', message: 'App not found.' }
	const ciphertext = await encryptAsync(parsed.secret, key())
	const uploadedAt = new Date()
	await db
		.insert(CustomerAppCredential)
		.values({
			appId: input.appId,
			kind: input.kind,
			ciphertext,
			uploadedById: input.uploadedById,
			uploadedAt,
		})
		.onConflictDoUpdate({
			target: [CustomerAppCredential.appId, CustomerAppCredential.kind],
			set: { ciphertext, uploadedById: input.uploadedById, uploadedAt },
		})
	return {
		ok: true,
		status: {
			kind: input.kind,
			set: true,
			uploadedAt: uploadedAt.toISOString(),
		},
	}
}

/** Set or not, and when. The ciphertext column is never selected. */
export async function listCredentialStatuses(
	appId: string,
): Promise<CredentialStatus[]> {
	const rows = await db
		.select({
			kind: CustomerAppCredential.kind,
			uploadedAt: CustomerAppCredential.uploadedAt,
		})
		.from(CustomerAppCredential)
		.where(eq(CustomerAppCredential.appId, appId))
	return credentialStatuses(rows)
}

export async function removeCredential(
	appId: string,
	kind: CustomerAppCredentialKind,
) {
	await db
		.delete(CustomerAppCredential)
		.where(
			and(
				eq(CustomerAppCredential.appId, appId),
				eq(CustomerAppCredential.kind, kind),
			),
		)
}

/**
 * Whether the stored credential still decrypts and has the shape of its kind.
 * The secret never leaves this function.
 */
export async function checkStoredCredential(
	appId: string,
	kind: CustomerAppCredentialKind,
): Promise<boolean> {
	const [row] = await db
		.select({ ciphertext: CustomerAppCredential.ciphertext })
		.from(CustomerAppCredential)
		.where(
			and(
				eq(CustomerAppCredential.appId, appId),
				eq(CustomerAppCredential.kind, kind),
			),
		)
		.limit(1)
	if (!row) return false
	// Outside the try: an unusable key throws CredentialKeyUnavailableError,
	// so the caller does not tell the operator to upload a good credential again.
	const encryptionKey = key()
	try {
		const plain = await decryptAsync(row.ciphertext, encryptionKey)
		const parsed = parseCredentialUpload(kind, JSON.parse(plain))
		return parsed.ok && (await importsAsKey(kind, parsed.secret))
	} catch {
		return false
	}
}
