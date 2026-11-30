// #!/usr/bin/env babel-node
// -*- coding: utf-8 -*-
/** @module daemon */
'use strict'
/* !
    region header
    [Project page](https://tsickert.com/gocryptfs-standalone)

    Copyright Torben Sickert (info["~at~"]tsickert.com) 07.11.2026

    License
    -------

    This library written by Torben Sickert stands under a creative commons
    naming 4.0 international license.
    See https://creativecommons.org/licenses/by/4.0/deed.de
    endregion
*/
// region imports
import type {ResolvedPair} from './settings'
import {LockedError, MassDeletionError} from './state'
import type {Change} from './type'
import type {Watcher} from './watch'
// endregion
// Waits for this long without further changes before synchronizing.
export const QUIET_PERIOD_IN_MILLISECONDS = 2 * 1000
// Synchronizes at the latest after this long while changes keep coming.
export const MAXIMAL_CHANGE_DELAY_IN_MILLISECONDS = 30 * 1000
// Restarts a failed watcher after this long.
export const WATCH_RETRY_INTERVAL_IN_MILLISECONDS = 5 * 60 * 1000
// Retries a run after this long while another process synchronizes the pair.
export const LOCKED_RETRY_INTERVAL_IN_MILLISECONDS = 10 * 1000

export interface DaemonOptions {
    /*
        Runs once after the abort when no run is active and watching ended
        (e.g. to seal pairs).
    */
    beforeStop?: () => Promise<void>
    /*
        Decides whether given changes still match the last synchronization
        (e.g. caused by its own writes), so a run triggered only by them can
        be skipped. Without it every change leads to a run.
    */
    isSynchronized?: (
        pair: ResolvedPair, changes: Array<Change>
    ) => Promise<boolean>
    // Timing of retries while the pair is locked (replaceable for testing).
    lockedRetryIntervalInMilliseconds?: number
    log: (text: string) => void
    // Timing of change triggered runs (replaceable for testing).
    maximalChangeDelayInMilliseconds?: number
    quietPeriodInMilliseconds?: number
    watchRetryIntervalInMilliseconds?: number
    pairs: Array<ResolvedPair>
    // Synchronizes one pair, resolves with a summary or null if idle.
    synchronizePair: (pair: ResolvedPair) => Promise<null | string>
    signal: AbortSignal
    /*
        Watches a pair for changes (see "watch" module), pairs are only
        synchronized in their interval without it.
    */
    watchPair?: (
        pair: ResolvedPair,
        onChange: (change: Change) => void,
        onError: (error: Error) => void
    ) => Watcher
}

interface PairState {
    // First and last change not synchronized yet.
    changedAt?: number
    lastChangedAt?: number
    // Changes not synchronized yet by side and path.
    changes: Map<string, Change>
    // Next synchronization by interval.
    dueAt: number
    // Whether a refused mass deletion has been logged since the last run.
    massDeletionReported: boolean
    // Whether the last attempt to watch failed.
    watchFailed: boolean
    watcher?: Watcher
    // When to (re)start watching, undefined while watching or disabled.
    watchAt?: number
}
/**
 * Waits given time or until given signal aborts.
 * @param milliseconds - Time to wait.
 * @param signal - Abort signal.
 * @returns Promise resolving after the time or on abort.
 */
export const sleep = (
    milliseconds: number, signal: AbortSignal
): Promise<void> =>
    new Promise((resolve) => {
        if (signal.aborted) {
            resolve()

            return
        }

        /**
         * Stops waiting and resolves.
         */
        const done = () => {
            clearTimeout(timer)
            signal.removeEventListener('abort', done)
            resolve()
        }
        const timer = setTimeout(done, milliseconds)
        signal.addEventListener('abort', done)
    })
/**
 * Synchronizes all given pairs right away and afterwards each one shortly
 * after changes (if watched) or at the latest in its own interval until given
 * signal aborts. Runs never overlap, so a slow pair delays the others instead
 * of competing for disk and cpu. Failures are logged and retried in the next
 * interval (shortly if another process synchronizes the pair, refused mass
 * deletions get logged once until a run succeeds again), failed
 * watchers get restarted periodically.
 * @param options - Pairs, synchronization, watching and logging.
 * @returns Promise resolving after the abort when no run is active anymore
 * and "beforeStop" finished.
 */
export const runDaemon = async (options: DaemonOptions): Promise<void> => {
    const LOCKED_RETRY_INTERVAL = LOCKED_RETRY_INTERVAL_IN_MILLISECONDS
    const MAXIMAL_CHANGE_DELAY = MAXIMAL_CHANGE_DELAY_IN_MILLISECONDS
    const QUIET_PERIOD = QUIET_PERIOD_IN_MILLISECONDS
    const WATCH_RETRY_INTERVAL = WATCH_RETRY_INTERVAL_IN_MILLISECONDS
    const {
        beforeStop,
        isSynchronized,
        lockedRetryIntervalInMilliseconds = LOCKED_RETRY_INTERVAL,
        log,
        maximalChangeDelayInMilliseconds = MAXIMAL_CHANGE_DELAY,
        pairs,
        quietPeriodInMilliseconds = QUIET_PERIOD,
        signal,
        synchronizePair,
        watchPair,
        watchRetryIntervalInMilliseconds = WATCH_RETRY_INTERVAL
    } = options
    const states = new Map<string, PairState>(pairs.map((pair) => [
        pair.name,
        {
            changes: new Map(),
            dueAt: 0,
            massDeletionReported: false,
            watchAt: watchPair && pair.watch ? 0 : undefined,
            watchFailed: false
        }
    ]))
    /**
     * Retrieves the state of given pair.
     * @param pair - Pair to get the state for.
     * @returns State of the pair.
     */
    const getState = (pair: ResolvedPair) => states.get(pair.name) as PairState

    // Interrupts waiting when something changed.
    let wakeUp = new AbortController()

    /**
     * Extracts a message from given error.
     * @param error - Error to describe.
     * @returns Error message.
     */
    const getMessage = (error: unknown) =>
        error instanceof Error ? error.message : String(error)
    /**
     * Determines when given pair should be synchronized next: at its
     * interval or after a quiet period following changes, but not later than
     * the maximal change delay.
     * @param state - State of the pair.
     * @returns Timestamp of the next synchronization in milliseconds.
     */
    const getSynchronizationDueAt = (state: PairState): number =>
        state.changedAt === undefined ?
            state.dueAt :
            Math.min(
                state.dueAt,
                (state.lastChangedAt ?? state.changedAt) +
                    quietPeriodInMilliseconds,
                state.changedAt + maximalChangeDelayInMilliseconds
            )

    // NOTE: Any doubt (including a failing check) leads to a run.
    /**
     * Checks whether given pair is synchronized already despite given
     * changes.
     * @param pair - Pair to check.
     * @param changes - Changes not synchronized yet.
     * @returns Promise resolving to true if no run is needed.
     */
    const isAlreadySynchronized = async (
        pair: ResolvedPair, changes: Array<Change>
    ): Promise<boolean> => {
        if (!isSynchronized || changes.length === 0)
            return false

        try {
            return await isSynchronized(pair, changes)
        } catch {
            return false
        }
    }

    /**
     * Stops watching given pair after a watcher error, logs it and schedules
     * a restart.
     * @param pair - Pair to stop watching.
     * @param error - Error of the watcher.
     */
    const stopWatching = (pair: ResolvedPair, error: unknown) => {
        const state = getState(pair)
        // NOTE: Both sides may report the same problem.
        if (!state.watcher)
            return

        state.watcher.close()
        state.watcher = undefined
        state.watchAt = Date.now() + watchRetryIntervalInMilliseconds
        state.watchFailed = true
        log(
            `"${pair.name}": watching for changes failed ` +
            `(${getMessage(error)}), synchronizing in its interval until ` +
            'watching works again.'
        )
        wakeUp.abort()
    }
    /**
     * Starts watching given pair and records reported changes, schedules a
     * retry if watching fails.
     * @param pair - Pair to watch.
     */
    const startWatching = (pair: ResolvedPair) => {
        const state = getState(pair)
        try {
            const watcher = (watchPair as Required<DaemonOptions>['watchPair'])(
                pair,
                (change) => {
                    const now = Date.now()
                    state.changedAt ??= now
                    state.lastChangedAt = now
                    state.changes.set(
                        JSON.stringify([change.side, change.path]), change
                    )
                    wakeUp.abort()
                },
                (error) => {
                    stopWatching(pair, error)
                }
            )
            state.watcher = watcher
            state.watchAt = undefined

            if (state.watchFailed) {
                state.watchFailed = false
                log(`"${pair.name}": watching for changes again.`)
                // Catch up with changes missed in the meantime.
                state.dueAt = Date.now()
            }
        } catch (error) {
            state.watchAt = Date.now() + watchRetryIntervalInMilliseconds
            // Repeated failures are only logged once.
            if (!state.watchFailed) {
                state.watchFailed = true
                log(
                    `"${pair.name}": watching for changes failed ` +
                    `(${getMessage(error)}), synchronizing in its interval ` +
                    'until watching works again.'
                )
            }
        }
    }

    log(
        `Started synchronizing ${pairs.map((pair) =>
            `"${pair.name}" every ` +
            `${String(pair.intervalInMilliseconds / 1000)}s` +
            (getState(pair).watchAt === undefined ? '' : ' and on changes')
        ).join(', ')}.`
    )

    // NOTE: A function to not let the compiler narrow the flag once.
    /**
     * Checks whether the daemon was asked to stop.
     * @returns True if the signal aborted.
     */
    const isStopped = () => signal.aborted

    try {
        while (!isStopped()) {
            for (const pair of pairs) {
                if (isStopped())
                    break

                const state = getState(pair)
                if (getSynchronizationDueAt(state) <= Date.now()) {
                    const changes = [...state.changes.values()]
                    const isDueByChangesOnly = state.dueAt > Date.now()
                    /*
                        NOTE: Changes during the run (including our own
                        writes) get collected for the next check.
                    */
                    state.changedAt = undefined
                    state.lastChangedAt = undefined
                    state.changes = new Map()

                    // Skips runs only caused by our own (former) writes.
                    if (
                        !isDueByChangesOnly ||
                        !await isAlreadySynchronized(pair, changes)
                    ) {
                        let nextRunIn = pair.intervalInMilliseconds
                        try {
                            const summary = await synchronizePair(pair)
                            state.massDeletionReported = false
                            if (summary)
                                log(`"${pair.name}": ${summary}`)
                        } catch (error) {
                            if (error instanceof MassDeletionError) {
                                /*
                                    NOTE: Retried like failures, but only
                                    reported once until a run succeeds.
                                */
                                if (!state.massDeletionReported)
                                    log(`"${pair.name}": ${error.message}`)
                                state.massDeletionReported = true
                            } else if (error instanceof LockedError) {
                                /*
                                    NOTE: A full run follows, so the
                                    collected changes are covered.
                                */
                                nextRunIn = Math.min(
                                    nextRunIn,
                                    lockedRetryIntervalInMilliseconds
                                )
                                log(
                                    `"${pair.name}": ${error.message} ` +
                                    `Retrying in ${String(nextRunIn / 1000)}s.`
                                )
                            } else
                                log(
                                    `"${pair.name}" failed: ` +
                                    getMessage(error)
                                )
                        }

                        state.dueAt = Date.now() + nextRunIn
                    }
                }

                // NOTE: Started after the first run created missing roots.
                if (
                    !isStopped() &&
                    state.watchAt !== undefined &&
                    state.watchAt <= Date.now()
                )
                    startWatching(pair)
            }

            const nextAt = Math.min(...[...states.values()].map((state) =>
                Math.min(
                    getSynchronizationDueAt(state), state.watchAt ?? Infinity
                )
            ))
            await sleep(
                Math.max(0, nextAt - Date.now()),
                AbortSignal.any([signal, wakeUp.signal])
            )
            if (wakeUp.signal.aborted)
                wakeUp = new AbortController()
        }
    } finally {
        for (const state of states.values())
            state.watcher?.close()
    }

    await beforeStop?.()

    log('Stopped.')
}
