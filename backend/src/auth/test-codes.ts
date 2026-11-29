import { createHmac } from 'crypto';
import { config } from '../config/config';
import { User, UserRole } from '../db/entities';

/**
 * Accounts that get their own sign-in code on a test server: anyone who is
 * more than a plain customer (docs/09 #18): admin, organiser, distributor,
 * gate staff, B2B seller. People with a job on an event (event admin, seller,
 * scanner) do too; that is a database lookup, see AuthService.
 */
export function isPrivileged(u: Pick<User, 'role' | 'extraRoles'> | null | undefined) {
  const plain: UserRole = 'customer';
  return !!u && (u.role !== plain || (u.extraRoles ?? []).some((r) => r !== plain));
}

/**
 * On a test server (TEST_MODE) everyone signs in with the shared test code,
 * except admins, organisers and distributors: their code is derived from a
 * server secret, the test code and their number, so people who know the
 * shared code can't sign in as them. Admins look codes up in the Organiser
 * app (Events › Test Codes).
 *
 * The key is the server's OTP pepper, never the shared code alone: every
 * tester knows the shared code, and a code keyed only by it could be worked
 * out for any number. The pepper moves with the server (deploy kits), so the
 * codes survive a move.
 */
export function personalTestCode(testCode: string, phone: string, secret: string = config().otpPepper) {
  const h = createHmac('sha256', secret).update(`gatepass-test|${testCode}|${phone}`).digest();
  return String(h.readUInt32BE(0) % 1_000_000).padStart(6, '0');
}
