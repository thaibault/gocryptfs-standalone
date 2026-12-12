// #!/usr/bin/env babel-node
// -*- coding: utf-8 -*-
/** @module plan */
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
import {posix} from 'path'

import {getPlainSize} from './content'
import type {
    Action, ConflictResolution, Side, Snapshot, Snapshots, StateEntry
} from './type'
// endregion
// Order in which planned actions have to be applied.
export const ACTION_ORDER: Array<Action['type']> = [
    'skip',
    // NOTE: Deletions first, so case-only renames on case insensitive file
    // systems do not trash freshly transferred files.
    'trash',
    'removeDirectory',
    'createDirectory',
    'conflict',
    'compare',
    'verify',
    'transfer',
    'record',
    'forget'
]
/**
 * Checks whether two snapshots describe the same entry state.
 * @param first - First snapshot.
 * @param second - Second snapshot.
 * @returns Indicates equality.
 */
export const isSameSnapshot = (
    first: Snapshot | undefined, second: Snapshot | undefined
): boolean =>
    first === second || (
        first !== undefined &&
        second !== undefined &&
        first.type === second.type &&
        first.ctimeMs === second.ctimeMs &&
        first.size === second.size &&
        first.mtimeMs === second.mtimeMs &&
        first.target === second.target
    )
/**
 * Checks whether only the change time differs. Content may be the same
 * (permissions or extended attributes changed) or modified while the
 * modification time has been restored.
 * @param current - Current snapshot.
 * @param last - Snapshot after the last synchronization.
 * @returns Indicates a change time only change.
 */
export const hasOnlyChangeTimeChanged = (
    current: Snapshot, last: Snapshot
): boolean =>
    current.ctimeMs !== last.ctimeMs &&
    isSameSnapshot(current, {...last, ctimeMs: current.ctimeMs})
/**
 * Returns the other side of a pair.
 * @param side - Given side.
 * @returns Opposite side.
 */
export const getOtherSide = (side: Side): Side =>
    side === 'plain' ? 'cipher' : 'plain'
/**
 * Formats given date for conflict file names (local time, no characters
 * which are invalid on any supported platform).
 * @param date - Date to format.
 * @returns Formatted date.
 */
export const formatConflictDate = (date: Date): string => {
    /**
     * Pads given number to two digits.
     * @param value - Number to pad.
     * @returns Padded number.
     */
    const pad = (value: number) => String(value).padStart(2, '0')

    return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-` +
        `${pad(date.getDate())} ${pad(date.getHours())}-` +
        `${pad(date.getMinutes())}-${pad(date.getSeconds())}`
}
/**
 * Derives a not yet taken conflict copy name for given path.
 * @param path - Relative (posix) path of the conflicting entry.
 * @param host - Name of this machine.
 * @param date - Time of the synchronization.
 * @param isTaken - Checks whether a relative path is already in use.
 * @returns Relative conflict copy path.
 */
export const getConflictPath = (
    path: string,
    host: string,
    date: Date,
    isTaken: (path: string) => boolean
): string => {
    const directory = posix.dirname(path)
    const name = posix.basename(path)
    // NOTE: Dot files like ".bashrc" have no extension.
    const extension = posix.extname(name)
    const stem = name.slice(0, name.length - extension.length)

    for (let counter = 1; ; counter += 1) {
        const candidate = posix.join(
            directory,
            `${stem} (conflict ${host} ${formatConflictDate(date)}` +
            `${counter > 1 ? ` ${String(counter)}` : ''})${extension}`
        )
        if (!isTaken(candidate))
            return candidate
    }
}
/**
 * Decides how to synchronize both sides based on their current state and
 * the state after the last synchronization.
 * @param plain - Current entries of the plaintext directory.
 * @param cipher - Current entries of the vault.
 * @param state - Entries after the last synchronization.
 * @param host - Name of this machine (used for conflict copies).
 * @param date - Time of the synchronization (used for conflict copies).
 * @param isSealed - Indicates a (partially) removed plaintext directory (see
 * "seal" in the "synchronize" module): missing plaintext entries get restored
 * from the vault instead of being deleted there.
 * @returns Actions sorted in the order to apply them.
 */
export const createPlan = (
    plain: Snapshots,
    cipher: Snapshots,
    state: Record<string, StateEntry>,
    host: string,
    date: Date,
    isSealed = false
): Array<Action> => {
    const actions: Array<Action> = []
    const conflictPaths = new Set<string>()

    /**
     * Determines a free conflict copy path for given path and which side's
     * (older) version gets renamed.
     * @param path - Conflicting path.
     * @param plainSnapshot - Snapshot of the plaintext side.
     * @param cipherSnapshot - Snapshot of the vault side.
     * @returns Conflict path and losing side.
     */
    const resolveConflict = (
        path: string, plainSnapshot: Snapshot, cipherSnapshot: Snapshot
    ): ConflictResolution => {
        const conflictPath = getConflictPath(
            path,
            host,
            date,
            (candidate) =>
                plain.has(candidate) ||
                cipher.has(candidate) ||
                Object.prototype.hasOwnProperty.call(state, candidate) ||
                conflictPaths.has(candidate)
        )
        conflictPaths.add(conflictPath)

        return {
            conflictPath,
            // The older version gets renamed (local version wins ties).
            loser: plainSnapshot.mtimeMs < cipherSnapshot.mtimeMs ?
                'plain' :
                'cipher'
        }
    }
    /**
     * Plans how to reconcile an entry existing on both sides which differ
     * from the last known state: records equal directories and links,
     * compares or reports conflicts for files.
     * @param path - Path of the entry.
     * @param plainSnapshot - Snapshot of the plaintext side.
     * @param cipherSnapshot - Snapshot of the vault side.
     */
    const planDivergence = (
        path: string, plainSnapshot: Snapshot, cipherSnapshot: Snapshot
    ) => {
        if (plainSnapshot.type === 'directory')
            actions.push({type: 'record', path})
        else if (plainSnapshot.type === 'symbolicLink')
            actions.push(
                plainSnapshot.target === cipherSnapshot.target ?
                    {type: 'record', path} :
                    {
                        type: 'conflict',
                        path,
                        ...resolveConflict(path, plainSnapshot, cipherSnapshot)
                    }
            )
        else
            actions.push({
                // Different sizes can never have the same content.
                type: getPlainSize(cipherSnapshot.size) === plainSnapshot.size ?
                    'compare' :
                    'conflict',
                path,
                ...resolveConflict(path, plainSnapshot, cipherSnapshot)
            })
    }
    /**
     * Plans to copy an entry to the other side.
     * @param path - Path of the entry.
     * @param snapshot - Snapshot of the existing entry.
     * @param from - Side the entry exists on.
     */
    const planCopy = (path: string, snapshot: Snapshot, from: Side) => {
        actions.push(snapshot.type === 'directory' ?
            {type: 'createDirectory', path, side: getOtherSide(from)} :
            {type: 'transfer', path, from}
        )
    }
    /**
     * Plans to propagate a deletion from the other side to given side, or to
     * copy the entry back if it was modified since the last known state.
     * @param path - Path of the entry.
     * @param snapshot - Snapshot of the entry still existing on given side.
     * @param side - Side the entry still exists on.
     * @param last - Last known snapshot of the entry on given side.
     */
    const planDeletion = (
        path: string, snapshot: Snapshot, side: Side, last: Snapshot
    ) => {
        /*
            NOTE: Change time only changes do not count, the trash keeps
            the version anyway.
        */
        if (
            !isSameSnapshot(snapshot, last) &&
            !hasOnlyChangeTimeChanged(snapshot, last)
        )
            // NOTE: A modification beats a deletion, nothing gets lost.
            planCopy(path, snapshot, side)
        else
            actions.push({
                type: snapshot.type === 'directory' ?
                    'removeDirectory' :
                    'trash',
                path,
                side
            })
    }

    const paths = new Set([...plain.keys(), ...cipher.keys()])
    for (const path of Object.keys(state))
        paths.add(path)

    /*
        NOTE: Entries below a path whose type differs on both sides are left
        out as well: Below a plaintext symbolic link (or file) where the vault
        holds a directory, transfers would write outside the plaintext
        directory (or fail) and known entries would look deleted.
    */
    const typeMismatches = new Set<string>()
    /**
     * Finds the closest parent of given path whose type differs on both
     * sides.
     * @param path - Relative posix path.
     * @returns Parent path or undefined if there is none.
     */
    const findTypeMismatchParent = (path: string): string | undefined => {
        for (
            let current = posix.dirname(path);
            current !== '.';
            current = posix.dirname(current)
        )
            if (typeMismatches.has(current))
                return current

        return undefined
    }

    for (const path of [...paths].sort()) {
        const plainSnapshot = plain.get(path)
        const cipherSnapshot = cipher.get(path)
        const entry: StateEntry | undefined =
            Object.prototype.hasOwnProperty.call(state, path) ?
                state[path] :
                undefined

        const typeMismatchParent = findTypeMismatchParent(path)
        if (typeMismatchParent !== undefined) {
            typeMismatches.add(path)
            actions.push({
                type: 'skip',
                path,
                reason: `Type of parent "${typeMismatchParent}" differs ` +
                    'between plaintext directory and vault.'
            })

            continue
        }

        if (
            plainSnapshot &&
            cipherSnapshot &&
            plainSnapshot.type !== cipherSnapshot.type
        ) {
            typeMismatches.add(path)
            actions.push({
                type: 'skip',
                path,
                reason: `Type differs: ${plainSnapshot.type} in plaintext ` +
                    `directory, ${cipherSnapshot.type} in vault.`
            })

            continue
        }

        if (!entry) {
            if (plainSnapshot && cipherSnapshot)
                planDivergence(path, plainSnapshot, cipherSnapshot)
            else if (plainSnapshot)
                planCopy(path, plainSnapshot, 'plain')
            else if (cipherSnapshot)
                planCopy(path, cipherSnapshot, 'cipher')

            continue
        }

        if (!plainSnapshot && !cipherSnapshot)
            actions.push({type: 'forget', path})
        else if (!plainSnapshot && cipherSnapshot)
            if (isSealed)
                // NOTE: Removed by sealing, not by the user.
                planCopy(path, cipherSnapshot, 'cipher')
            else
                planDeletion(path, cipherSnapshot, 'cipher', entry.cipher)
        else if (plainSnapshot && !cipherSnapshot)
            planDeletion(path, plainSnapshot, 'plain', entry.plain)
        else if (plainSnapshot && cipherSnapshot) {
            const plainChanged = !isSameSnapshot(plainSnapshot, entry.plain)
            const cipherChanged = !isSameSnapshot(cipherSnapshot, entry.cipher)

            if (plainChanged && cipherChanged)
                planDivergence(path, plainSnapshot, cipherSnapshot)
            else if (plainChanged)
                actions.push({
                    type: hasOnlyChangeTimeChanged(plainSnapshot, entry.plain) ?
                        'verify' :
                        'transfer',
                    path,
                    from: 'plain'
                })
            else if (cipherChanged)
                actions.push({
                    type: hasOnlyChangeTimeChanged(
                        cipherSnapshot, entry.cipher
                    ) ?
                        'verify' :
                        'transfer',
                    path,
                    from: 'cipher'
                })
        }
    }

    /**
     * Determines the execution rank of given action.
     * @param action - Action to rank.
     * @returns Index in the action order.
     */
    const getRank = (action: Action): number =>
        ACTION_ORDER.indexOf(action.type)
    /**
     * Determines the nesting depth of given path.
     * @param path - Relative posix path.
     * @returns Number of path segments.
     */
    const getDepth = (path: string): number => path.split('/').length

    return actions.sort((first, second) =>
        getRank(first) - getRank(second) ||
        // Remove nested directories before their parents.
        (first.type === 'removeDirectory' ?
            getDepth(second.path) - getDepth(first.path) :
            0) ||
        (first.path < second.path ? -1 : first.path > second.path ? 1 : 0)
    )
}
