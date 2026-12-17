import { NuvioError, resumeNuvio } from '../providers/nuvio'
import { day, sql } from './common'

// The Workflow can persist this value even when D1 is unavailable. Never put
// plaintext tokens, provider responses, the encryption key or profile IDs here.
type Recovery = { rotation: string; sealed: string }
export class DeferredNuvioSave extends Error {
  constructor(readonly recovery: Recovery) {
    super('Nuvio save awaiting database recovery')
  }
}

// The lease covers the full Workflow backoff, including delayed execution.
const recoveryWindow = 3 * (day / 24)
const saveFailure = () => NuvioError.session('nuvio:refresh:save_failed')
const lost = () => NuvioError.session('nuvio:refresh:claim_lost')

// The ID belongs to one renewal on one connection. Disconnecting removes
// it, so a delayed retry can never replace a new link or a later rotation.
async function writeSession(env: Env, { rotation, sealed }: Recovery, background: boolean) {
  const result = await sql(
    env,
    `UPDATE history_accounts SET sealed=?,nuvio_save_state='saved',nuvio_saved_at=?,
       nuvio_rotation=NULL,claim=CASE WHEN ? THEN NULL ELSE claim END,lease_until=?,
       retry_at=CASE WHEN error LIKE '%[nuvio:refresh:recovery_expired]' THEN 0 ELSE retry_at END,
       next_sync=0,error=CASE WHEN error LIKE '%[nuvio:refresh:recovery_expired]' THEN NULL ELSE error END
     WHERE nuvio_rotation=? AND source='nuvio'`,
    sealed,
    Date.now(),
    Number(background),
    background ? 0 : Date.now() + 90000,
    rotation,
  ).run()
  return result.meta.changes === 1
}

export async function recoverNuvioSave(env: Env, recovery: Recovery) {
  // Zero changes means the save already committed or the link was removed.
  // A thrown error makes Workflows retry only this write.
  try {
    await writeSession(env, recovery, true)
  } catch {
    throw new Error('Nuvio save awaiting database recovery')
  }
}

async function saveRotation(env: Env, recovery: Recovery, profile: string, claim: string) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (await writeSession(env, recovery, false)) return
      // A commit can succeed even if its acknowledgement is lost.
      if (
        await sql(
          env,
          `SELECT 1 FROM history_accounts WHERE profile=? AND source='nuvio' AND claim=?
           AND nuvio_save_state='saved' AND sealed=?`,
          profile,
          claim,
          recovery.sealed,
        ).first()
      )
        return
      throw lost()
    } catch (error) {
      if (error instanceof NuvioError) throw error
    }
  }
  // If the main column cannot be written, keep the encrypted replacement
  // beside it. A later sync must promote it before making any provider call.
  let staged: D1Result
  try {
    staged = await sql(
      env,
      `UPDATE history_accounts SET nuvio_pending_sealed=?,nuvio_save_state='failed',nuvio_rotation=NULL
       WHERE nuvio_rotation=? AND source='nuvio'`,
      recovery.sealed,
      recovery.rotation,
    ).run()
  } catch {
    throw new DeferredNuvioSave(recovery)
  }
  if (!staged.meta.changes) throw lost()
  throw saveFailure()
}

export async function resumeSavedNuvio(
  env: Env,
  profile: string,
  claim: string,
  account: { sealed: string; staged: number; unresolved: number },
) {
  if (account.unresolved) {
    // A rotation outlived its recovery window. Do not replay the possibly
    // consumed grant. Keep its ID so a late durable save can still finish.
    await sql(
      env,
      `UPDATE history_accounts SET nuvio_save_state='failed'
       WHERE profile=? AND source='nuvio' AND claim=? AND nuvio_rotation IS NOT NULL`,
      profile,
      claim,
    ).run()
    throw NuvioError.session('nuvio:refresh:recovery_expired')
  }
  if (account.staged) {
    let promoted: D1Result
    try {
      promoted = await sql(
        env,
        `UPDATE history_accounts SET sealed=nuvio_pending_sealed,nuvio_pending_sealed=NULL,
           nuvio_save_state='saved',nuvio_saved_at=?
         WHERE profile=? AND source='nuvio' AND claim=? AND nuvio_pending_sealed=?`,
        Date.now(),
        profile,
        claim,
        account.sealed,
      ).run()
    } catch {
      throw saveFailure()
    }
    if (!promoted.meta.changes) throw lost()
  }

  const rotation = crypto.randomUUID()
  let requesting = false
  try {
    return await resumeNuvio(
      env,
      profile,
      account.sealed,
      async (sealed) => {
        requesting = false
        await saveRotation(env, { rotation, sealed }, profile, claim)
      },
      async () => {
        // Acquire before submitting the single-use grant. A job replacement
        // may reclaim ordinary page reads, but never an active renewal.
        const acquired = await sql(
          env,
          `UPDATE history_accounts SET nuvio_rotation=?,nuvio_save_state='pending',lease_until=?,next_sync=0
           WHERE profile=? AND source='nuvio' AND claim=? AND nuvio_rotation IS NULL
             AND nuvio_pending_sealed IS NULL AND sealed=?`,
          rotation,
          Date.now() + recoveryWindow,
          profile,
          claim,
          account.sealed,
        )
          .run()
          .then((result) => result.meta.changes === 1)
          .catch(async (error) => {
            // If the acknowledgement was lost, confirm our own marker before
            // submitting the grant. Never proceed on an ambiguous lock.
            const confirmed = await sql(
              env,
              'SELECT 1 FROM history_accounts WHERE nuvio_rotation=? AND claim=? AND lease_until>?',
              rotation,
              claim,
              Date.now(),
            ).first()
            if (!confirmed) throw error
            return true
          })
        if (!acquired) throw lost()
        requesting = true
      },
    )
  } catch (error) {
    if (requesting) {
      // No usable replacement was received. A later profile/PIN check must
      // never change the recorded outcome of an already completed save.
      await sql(
        env,
        `UPDATE history_accounts SET nuvio_save_state='rejected',nuvio_rotation=NULL,lease_until=?
         WHERE nuvio_rotation=? AND source='nuvio'`,
        Date.now() + 90000,
        rotation,
      ).run()
    }
    throw error
  }
}
