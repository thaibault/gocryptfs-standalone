// #!/usr/bin/env babel-node
// -*- coding: utf-8 -*-
'use strict'
/* !
    region header
    Copyright Torben Sickert (info["~at~"]tsickert.com) 07.11.2026

    License
    -------

    This library written by Torben Sickert stands under a creative commons
    naming 4.0 international license.
    See https://creativecommons.org/licenses/by/4.0/deed.de
    endregion
*/
// region imports
import {utimesSync, writeFileSync} from 'fs'
import {
    chmod,
    lstat,
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    readlink,
    rm,
    symlink,
    utimes,
    writeFile
} from 'fs/promises'
import {tmpdir} from 'os'
import {dirname, join} from 'path'

import {afterAll, beforeEach, describe, expect, test} from '@jest/globals'

import {initializeVault} from '../configuration'
import {createExcludeMatcher} from '../exclude'
import {
    decryptFileContent, deriveContentKey, encryptFileContent
} from '../content'
import {
    acquireLock,
    getPairDirectory,
    loadState,
    LockedError,
    MassDeletionError,
    purgeTrash,
    saveState,
    STATE_FILE_NAME
} from '../state'
import {
    findCaseCollisions,
    hasSameContent,
    isSynchronized,
    removePlaintext,
    synchronize
} from '../synchronize'
import {transformFile} from '../tree'
import type {Action, Change, SynchronizationResult} from '../type'
// endregion
const DATE = new Date(2026, 10, 7, 13, 4, 5)
const CONFLICT_SUFFIX = '(conflict host 2026-11-07 13-04-05)'

let root = ''
let plain = ''
let vault = ''
let configurationDirectory = ''
let key: Buffer = Buffer.alloc(0)
// Increasing modification times make every write detectable.
let time = 1_700_000_000

/**
 * Writes given content with a newer modification time than before.
 * @param path - File to write.
 * @param content - Content to write.
 * @returns Promise resolving when written.
 */
const write = async (path: string, content: string) => {
    await mkdir(dirname(path), {recursive: true})
    await writeFile(path, content)
    time += 10
    await utimes(path, time, time)
}
/**
 * Writes given content into the plaintext directory.
 * @param path - Relative path to write.
 * @param content - Content to write.
 * @returns Promise resolving when written.
 */
const writePlain = (path: string, content: string) =>
    write(join(plain, path), content)
/**
 * Encrypts given content into the vault to simulate a change made by another
 * machine.
 * @param path - Relative path to write.
 * @param content - Content to write.
 * @returns Promise resolving when written.
 */
const writeCipher = async (path: string, content: string) => {
    const source = join(root, 'source')
    await write(source, content)
    await mkdir(dirname(join(vault, path)), {recursive: true})
    await transformFile(encryptFileContent, key, source, join(vault, path))
}
/**
 * Decrypts a file of the vault.
 * @param path - Relative path to read.
 * @returns Promise resolving to the decrypted content.
 */
const readCipher = async (path: string): Promise<string> => {
    const target = join(root, 'target')
    await transformFile(decryptFileContent, key, join(vault, path), target)

    return readFile(target, {encoding: 'utf-8'})
}
/**
 * Reads a file of the plaintext directory.
 * @param path - Relative path to read.
 * @returns Promise resolving to the content.
 */
const readPlain = (path: string) =>
    readFile(join(plain, path), {encoding: 'utf-8'})
/**
 * Checks whether given path exists (without following links).
 * @param path - Path to check.
 * @returns Promise resolving to true if the path exists.
 */
const exists = async (path: string) => {
    try {
        await lstat(path)

        return true
    } catch {
        return false
    }
}

/**
 * Synchronizes the test pair and expects no failures.
 * @param dryRun - Indicates whether to only plan the actions.
 * @param excludes - Exclude patterns.
 * @returns Promise resolving to the reported actions without bookkeeping
 * ones.
 */
const sync = async (dryRun = false, excludes: Array<string> = []) => {
    const actions: Array<Action> = []
    const result = await synchronize({
        configurationDirectory,
        date: DATE,
        dryRun,
        excludes: createExcludeMatcher(excludes),
        host: 'host',
        key,
        onAction: (action) => actions.push(action),
        plainPath: plain,
        vaultPath: vault
    })

    expect(result.failed).toStrictEqual([])

    return actions.filter(({type}) => !['forget', 'record'].includes(type))
}

/**
 * Synchronizes the test pair with given options.
 * @param options - Mass deletion options.
 * @param options.allowMassDeletion - Allows mass deletions.
 * @param options.maximalDeletionPercentage - Maximal share of deleted
 * entries.
 * @returns Promise resolving to the synchronization result.
 */
const syncWith = (options: {
    allowMassDeletion?: boolean, maximalDeletionPercentage?: number
}) => synchronize({
    configurationDirectory,
    date: DATE,
    host: 'host',
    key,
    plainPath: plain,
    vaultPath: vault,
    ...options
})
/**
 * Synchronizes the test pair and expects no failures.
 * @param seal - Indicates whether to seal the pair afterwards.
 * @param excludes - Exclude patterns.
 * @returns Promise resolving to the synchronization result and the
 * reported actions without bookkeeping ones.
 */
const syncWithResult = async (
    seal = false, excludes: Array<string> = []
): Promise<SynchronizationResult & {changes: Array<Action>}> => {
    const changes: Array<Action> = []
    const result = await synchronize({
        configurationDirectory,
        date: DATE,
        excludes: createExcludeMatcher(excludes),
        host: 'host',
        key,
        onAction: (action) => {
            if (!['forget', 'record'].includes(action.type))
                changes.push(action)
        },
        plainPath: plain,
        seal,
        vaultPath: vault
    })

    expect(result.failed).toStrictEqual([])

    return {...result, changes}
}
/**
 * Loads the state of the test pair.
 * @returns Promise resolving to the state.
 */
const getState = async () => (await loadState(
    getPairDirectory(plain, vault, configurationDirectory), plain, vault
)).state
/**
 * Modifies and saves the state of the test pair.
 * @param change - Modifies given state in place.
 * @returns Promise resolving when saved.
 */
const setState = async (
    change: (state: Awaited<ReturnType<typeof getState>>) => void
) => {
    const state = await getState()
    change(state)
    await saveState(
        getPairDirectory(plain, vault, configurationDirectory), state
    )
}

describe('synchronize', () => {
    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), 'gocryptfs-standalone-'))
        plain = join(root, 'plain')
        vault = join(root, 'vault')
        configurationDirectory = join(root, 'configuration')
        key = deriveContentKey(
            await initializeVault(vault, Buffer.from('secret'), 10)
        )
    })
    afterAll(async () => {
        await rm(root, {force: true, recursive: true})
    })

    test('initial synchronization merges both sides', async () => {
        await writeCipher('remote/a.txt', 'remote')
        await writePlain('local/b.txt', 'local')
        await mkdir(join(plain, 'empty'))

        expect(await sync()).toStrictEqual([
            {type: 'createDirectory', path: 'empty', side: 'cipher'},
            {type: 'createDirectory', path: 'local', side: 'cipher'},
            {type: 'createDirectory', path: 'remote', side: 'plain'},
            {type: 'transfer', path: 'local/b.txt', from: 'plain'},
            {type: 'transfer', path: 'remote/a.txt', from: 'cipher'}
        ])
        expect(await readPlain('remote/a.txt')).toStrictEqual('remote')
        expect(await readCipher('local/b.txt')).toStrictEqual('local')
        expect(await exists(join(vault, 'empty'))).toStrictEqual(true)
        // Modification times are mirrored.
        expect((await lstat(join(vault, 'local/b.txt'))).mtimeMs)
            .toStrictEqual((await lstat(join(plain, 'local/b.txt'))).mtimeMs)

        // Nothing left to do afterwards.
        expect(await sync()).toStrictEqual([])
    })
    test('changes propagate in both directions', async () => {
        await writePlain('a.txt', 'one')
        await writePlain('b.txt', 'one')
        await sync()

        await writePlain('a.txt', 'two')
        await writeCipher('b.txt', 'three')

        expect(await sync()).toStrictEqual([
            {type: 'transfer', path: 'a.txt', from: 'plain'},
            {type: 'transfer', path: 'b.txt', from: 'cipher'}
        ])
        expect(await readCipher('a.txt')).toStrictEqual('two')
        expect(await readPlain('b.txt')).toStrictEqual('three')
        expect(await sync()).toStrictEqual([])
    })
    test('deletions are moved into the trash', async () => {
        await writePlain('a.txt', 'a')
        await writePlain('dir/b.txt', 'b')
        await sync()

        await rm(join(plain, 'a.txt'))
        await rm(join(vault, 'dir'), {recursive: true})

        expect(await sync()).toStrictEqual([
            {type: 'trash', path: 'a.txt', side: 'cipher'},
            {type: 'trash', path: 'dir/b.txt', side: 'plain'},
            {type: 'removeDirectory', path: 'dir', side: 'plain'}
        ])
        expect(await exists(join(vault, 'a.txt'))).toStrictEqual(false)
        expect(await exists(join(plain, 'dir'))).toStrictEqual(false)

        const trash = join(
            getPairDirectory(plain, vault, configurationDirectory),
            'trash',
            DATE.toISOString().replace(/:/g, '-')
        )
        expect(await readFile(
            join(trash, 'plaintext/dir/b.txt'), {encoding: 'utf-8'}
        )).toStrictEqual('b')
        // Vault files stay encrypted in the trash.
        expect(await exists(join(trash, 'vault/a.txt'))).toStrictEqual(true)

        expect(await sync()).toStrictEqual([])
    })
    test('change time only changes are verified by content', async () => {
        await writePlain('a.txt', 'abc')
        await sync()

        await chmod(join(plain, 'a.txt'), 0o600)

        expect(await sync()).toStrictEqual([])
        expect(await readCipher('a.txt')).toStrictEqual('abc')
    })
    test('same sized edits keeping their mtime are transferred', async () => {
        await writePlain('a.txt', 'abc')
        await sync()

        const path = join(plain, 'a.txt')
        const {atimeMs, mtimeMs} = await lstat(path)
        await writeFile(path, 'xyz')
        await utimes(path, atimeMs / 1000, mtimeMs / 1000)
        expect((await lstat(path)).mtimeMs).toStrictEqual(mtimeMs)

        expect(await sync())
            .toStrictEqual([{type: 'transfer', path: 'a.txt', from: 'plain'}])
        expect(await readCipher('a.txt')).toStrictEqual('xyz')
        expect(await sync()).toStrictEqual([])
    })
    test('changes on both sides keep both versions', async () => {
        await writePlain('a.txt', 'base')
        await sync()

        await writePlain('a.txt', 'local change')
        await writeCipher('a.txt', 'remote change, newer')

        expect(await sync()).toStrictEqual([{
            type: 'conflict',
            path: 'a.txt',
            conflictPath: `a ${CONFLICT_SUFFIX}.txt`,
            loser: 'plain'
        }])
        expect(await readPlain('a.txt')).toStrictEqual('remote change, newer')
        expect(await readCipher('a.txt')).toStrictEqual('remote change, newer')
        expect(await readPlain(`a ${CONFLICT_SUFFIX}.txt`))
            .toStrictEqual('local change')
        expect(await readCipher(`a ${CONFLICT_SUFFIX}.txt`))
            .toStrictEqual('local change')

        expect(await sync()).toStrictEqual([])
    })
    test('existing equal copies are recognized without state', async () => {
        await writePlain('same.txt', 'equal')
        await writeCipher('same.txt', 'equal')
        await writePlain('other.txt', 'abc')
        await writeCipher('other.txt', 'xyz')

        const actions = await sync()

        expect(actions.map(({path, type}) => `${type} ${path}`))
            .toStrictEqual(['conflict other.txt'])
        expect((await readdir(plain)).sort()).toStrictEqual([
            'other (conflict host 2026-11-07 13-04-05).txt',
            'other.txt',
            'same.txt'
        ])
        expect(await readPlain('other.txt')).toStrictEqual('xyz')
        expect(await sync()).toStrictEqual([])
    })
    test('dry run changes nothing', async () => {
        await writePlain('a.txt', 'a')

        expect(await sync(true)).toStrictEqual(
            [{type: 'transfer', path: 'a.txt', from: 'plain'}]
        )
        expect(await exists(join(vault, 'a.txt'))).toStrictEqual(false)
        expect(await sync(true)).toHaveLength(1)
    })
    test('symbolic links are synchronized', async () => {
        await writePlain('a.txt', 'a')
        // NOTE: Keeps the vault from getting empty (refused otherwise).
        await writePlain('b.txt', 'b')
        await sync()
        await rm(join(vault, 'a.txt'))
        await symlink('target', join(plain, 'link'))

        expect(await sync()).toStrictEqual([
            {type: 'trash', path: 'a.txt', side: 'plain'},
            {type: 'transfer', path: 'link', from: 'plain'}
        ])
        expect(await readlink(join(vault, 'link'))).toStrictEqual('target')
    })
    test('a running synchronization locks the pair', async () => {
        const release = await acquireLock(
            getPairDirectory(plain, vault, configurationDirectory)
        )

        await expect(synchronize({
            configurationDirectory, key, plainPath: plain, vaultPath: vault
        })).rejects.toThrow(LockedError)

        await release()
        await expect(synchronize({
            configurationDirectory, key, plainPath: plain, vaultPath: vault
        })).resolves.toBeDefined()
    })
    test('hasSameContent', async () => {
        await writePlain('a', 'x'.repeat(5000))
        await writeCipher('a', 'x'.repeat(5000))
        await writePlain('b', 'x'.repeat(5000))
        await writeCipher('b', `${'x'.repeat(4999)}y`)

        expect(await hasSameContent(key, join(plain, 'a'), join(vault, 'a')))
            .toStrictEqual(true)
        expect(await hasSameContent(key, join(plain, 'b'), join(vault, 'b')))
            .toStrictEqual(false)
    })
    test('isSynchronized only accepts our own changes', async () => {
        /**
         * Checks whether given changes are synchronized already.
         * @param changes - Changes to check.
         * @returns Promise resolving to true if they are.
         */
        const check = (...changes: Array<Change>) => isSynchronized(
            {configurationDirectory, plainPath: plain, vaultPath: vault},
            changes
        )

        // Without any state nothing counts as synchronized.
        await writePlain('dir/a.txt', 'a')
        expect(await check({path: 'dir/a.txt', side: 'plain'}))
            .toStrictEqual(false)

        await sync()
        // Everything the synchronization wrote, including directories.
        expect(await check(
            {path: 'dir', side: 'cipher'},
            {path: 'dir/a.txt', side: 'cipher'},
            {path: 'dir/a.txt', side: 'plain'},
            // Gone entries the state does not know either.
            {path: 'gone.txt', side: 'plain'}
        )).toStrictEqual(true)

        // Unknown paths could be anything.
        expect(await check({path: null, side: 'plain'})).toStrictEqual(false)
        expect(await check({path: '', side: 'cipher'})).toStrictEqual(false)

        await writePlain('dir/b.txt', 'b')
        expect(await check(
            {path: 'dir/a.txt', side: 'plain'},
            {path: 'dir/b.txt', side: 'plain'}
        )).toStrictEqual(false)

        await writeCipher('dir/a.txt', 'changed')
        expect(await check({path: 'dir/a.txt', side: 'cipher'}))
            .toStrictEqual(false)

        await rm(join(plain, 'dir'), {recursive: true})
        expect(await check({path: 'dir', side: 'plain'})).toStrictEqual(false)
    })
    test('findCaseCollisions', () => {
        expect(findCaseCollisions(['a/B.txt', 'a/b.txt', 'c']))
            .toStrictEqual(new Set(['a/B.txt', 'a/b.txt']))
    })
    test('excluded entries are left alone on both sides', async () => {
        await writePlain('a.txt', 'a')
        await writePlain('cache/big.bin', 'big')
        await writeCipher('remote.tmp', 'tmp')
        const excludes = ['*.tmp', 'cache/']

        expect(await sync(false, excludes)).toStrictEqual(
            [{type: 'transfer', path: 'a.txt', from: 'plain'}]
        )
        expect(await exists(join(vault, 'cache'))).toStrictEqual(false)
        expect(await exists(join(plain, 'remote.tmp'))).toStrictEqual(false)

        // Excluding something already synchronized never deletes it.
        expect(await sync(false, [...excludes, 'a.txt'])).toStrictEqual([])
        expect(await exists(join(vault, 'a.txt'))).toStrictEqual(true)
        expect(await exists(join(plain, 'a.txt'))).toStrictEqual(true)
        // Without the pattern again it is still known as synchronized.
        expect(await sync(false, excludes)).toStrictEqual([])
        expect((await readdir(plain)).sort())
            .toStrictEqual(['a.txt', 'cache'])
    })
    test(
        'sealing removes synchronized plaintext, a run restores it',
        async () => {
            await writePlain('a.txt', 'a')
            await writePlain('dir/b.txt', 'b')
            await writePlain('dir/nested/c.txt', 'c')
            await writePlain('note.log', 'excluded')
            await symlink('a.txt', join(plain, 'link'))

            const sealed = await syncWithResult(true, ['*.log'])
            expect(sealed.changes).toHaveLength(6)
            expect(sealed.unsealed).toBeUndefined()
            expect(sealed.seal).toStrictEqual({
                kept: [
                    {path: 'note.log', reason: 'Excluded from synchronization.'}
                ],
                removed: 6
            })
            expect(await readdir(plain)).toStrictEqual(['note.log'])
            expect((await getState()).seal).toStrictEqual('sealed')

            // Missing plaintext is restored, nothing gets deleted in the vault.
            await writeCipher('dir/b.txt', 'remote')
            const restored = await syncWithResult(false, ['*.log'])
            expect(restored.unsealed).toStrictEqual(true)
            expect(restored.changes).toStrictEqual([
                {type: 'createDirectory', path: 'dir', side: 'plain'},
                {type: 'createDirectory', path: 'dir/nested', side: 'plain'},
                {type: 'transfer', path: 'a.txt', from: 'cipher'},
                {type: 'transfer', path: 'dir/b.txt', from: 'cipher'},
                {type: 'transfer', path: 'dir/nested/c.txt', from: 'cipher'},
                {type: 'transfer', path: 'link', from: 'cipher'}
            ])
            expect(await readPlain('dir/b.txt')).toStrictEqual('remote')
            expect(await readPlain('dir/nested/c.txt')).toStrictEqual('c')
            expect(await readlink(join(plain, 'link'))).toStrictEqual('a.txt')
            expect(await readPlain('note.log')).toStrictEqual('excluded')
            expect((await getState()).seal).toBeUndefined()

            expect((await syncWithResult(false, ['*.log'])).changes)
                .toStrictEqual([])
        }
    )
    test('sealing keeps plaintext the vault does not hold', async () => {
        await writePlain('changed.txt', 'one')
        await writePlain('remote.txt', 'one')
        await writePlain('same.txt', 'one')
        await sync()

        await writePlain('changed.txt', 'two')
        await writeCipher('remote.txt', 'two')
        await writePlain('new/new.txt', 'new')

        expect(await removePlaintext(
            {cipher: vault, plain}, (await getState()).entries
        )).toStrictEqual({
            kept: [
                {
                    path: 'changed.txt',
                    reason: 'Changed since the last synchronization.'
                },
                {
                    path: 'new/new.txt',
                    reason: 'Not synchronized to the vault (yet).'
                },
                {
                    path: 'remote.txt',
                    reason: 'The vault version changed since the last ' +
                        'synchronization.'
                }
            ],
            removed: 1
        })
        expect((await readdir(plain)).sort())
            .toStrictEqual(['changed.txt', 'new', 'remote.txt'])
    })
    test('removing plaintext keeps excluded entries', async () => {
        await writePlain('a.txt', 'a')
        await writePlain('cache/big.bin', 'big')
        await writePlain('note.log', 'log')
        await sync()

        // E.g. excluded after having been synchronized.
        expect(await removePlaintext(
            {cipher: vault, plain},
            (await getState()).entries,
            createExcludeMatcher(['*.log', 'cache/'])
        )).toStrictEqual({
            kept: [
                {
                    path: 'cache/big.bin',
                    reason: 'Excluded from synchronization.'
                },
                {path: 'note.log', reason: 'Excluded from synchronization.'}
            ],
            removed: 1
        })
        expect((await readdir(plain)).sort())
            .toStrictEqual(['cache', 'note.log'])
        expect(await readPlain('cache/big.bin')).toStrictEqual('big')
    })
    test('nothing is done through a plaintext symbolic link', async () => {
        await writePlain('docs/a.txt', 'a')
        await sync()

        // The plaintext directory gets replaced by a link to elsewhere.
        const outside = join(root, 'outside')
        await mkdir(outside)
        await rm(join(plain, 'docs'), {recursive: true})
        await symlink(outside, join(plain, 'docs'))
        await writeCipher('docs/b.txt', 'b')

        const result = await syncWith({})
        expect(result.failed).toStrictEqual([])
        expect(result.actions).toStrictEqual([
            {
                type: 'skip',
                path: 'docs',
                reason: 'Type differs: symbolicLink in plaintext ' +
                    'directory, directory in vault.'
            },
            ...['docs/a.txt', 'docs/b.txt'].map((path) => ({
                type: 'skip',
                path,
                reason: 'Type of parent "docs" differs between plaintext ' +
                    'directory and vault.'
            }))
        ])
        expect(await readdir(outside)).toStrictEqual([])
        expect(await readCipher('docs/a.txt')).toStrictEqual('a')
    })
    test('an interrupted seal restores instead of deleting', async () => {
        await writePlain('removed.txt', 'removed')
        await writePlain('kept.txt', 'kept')
        await writePlain('deleted-remotely.txt', 'deleted')
        await sync()

        // Crashed while removing: only parts of the plaintext are gone.
        await setState((state) => {
            state.seal = 'sealing'
        })
        await rm(join(plain, 'removed.txt'))
        await rm(join(vault, 'deleted-remotely.txt'))

        const result = await syncWithResult()
        expect(result.changes).toStrictEqual([
            {type: 'trash', path: 'deleted-remotely.txt', side: 'plain'},
            {type: 'transfer', path: 'removed.txt', from: 'cipher'}
        ])
        expect(result.unsealed).toStrictEqual(true)
        expect(await readPlain('removed.txt')).toStrictEqual('removed')
        expect(await readCipher('removed.txt')).toStrictEqual('removed')

        // Afterwards deletions count again.
        await rm(join(plain, 'removed.txt'))
        expect(await sync()).toStrictEqual(
            [{type: 'trash', path: 'removed.txt', side: 'cipher'}]
        )
    })
    test('changes made during a run are synchronized next time', async () => {
        await writePlain('a.txt', 'a')
        await writeCipher('b.txt', 'b')

        // Edits already transferred entries while the run continues.
        const result = await synchronize({
            configurationDirectory,
            date: DATE,
            host: 'host',
            key,
            onAction: (action) => {
                if (action.path === 'b.txt') {
                    writeFileSync(join(plain, 'a.txt'), 'edited')
                    time += 10
                    utimesSync(join(plain, 'a.txt'), time, time)
                }
            },
            plainPath: plain,
            vaultPath: vault
        })
        expect(result.failed).toStrictEqual([])
        expect(await readCipher('a.txt')).toStrictEqual('a')

        expect(await isSynchronized(
            {configurationDirectory, plainPath: plain, vaultPath: vault},
            [{path: 'a.txt', side: 'plain'}]
        )).toStrictEqual(false)
        expect(await sync()).toStrictEqual(
            [{type: 'transfer', path: 'a.txt', from: 'plain'}]
        )
        expect(await readCipher('a.txt')).toStrictEqual('edited')
    })
    test('a missing plaintext directory is refused', async () => {
        await writePlain('a.txt', 'a')
        await writePlain('dir/b.txt', 'b')
        await sync()
        const stateBefore = await getState()

        // E.g. a drive which is not mounted.
        await rm(plain, {force: true, recursive: true})
        await expect(syncWith({maximalDeletionPercentage: 100})).rejects
            .toThrow(new MassDeletionError(
                `The plaintext directory "${plain}" does not exist ` +
                'although 3 entries were synchronized before, nothing was ' +
                'changed (drive not mounted?). Synchronize with ' +
                '"--allow-mass-delete" if this is intended.'
            ))
        expect(await exists(plain)).toStrictEqual(false)
        expect(await readCipher('dir/b.txt')).toStrictEqual('b')
        expect(await getState()).toStrictEqual(stateBefore)
    })
    test('an emptied plaintext directory is refused', async () => {
        await writePlain('a.txt', 'a')
        await writePlain('dir/b.txt', 'b')
        await sync()
        const stateBefore = await getState()

        await rm(join(plain, 'a.txt'))
        await rm(join(plain, 'dir'), {recursive: true})
        await expect(syncWith({maximalDeletionPercentage: 100})).rejects
            .toThrow(new MassDeletionError(
                'The plaintext directory is empty although 3 entries were ' +
                'synchronized before, nothing was changed (drive not ' +
                'mounted or directory recreated?). Synchronize with ' +
                '"--allow-mass-delete" if this is intended.'
            ))
        expect(await readCipher('dir/b.txt')).toStrictEqual('b')
        expect(await getState()).toStrictEqual(stateBefore)
    })
    test('emptied plaintext is deleted in the vault if allowed', async () => {
        await writePlain('a.txt', 'a')
        await writePlain('dir/b.txt', 'b')
        await sync()

        await rm(plain, {force: true, recursive: true})
        const result = await syncWith({allowMassDeletion: true})
        expect(result.warning).toBeUndefined()
        expect(result.actions.map(({type}) => type).sort()).toStrictEqual(
            ['removeDirectory', 'trash', 'trash']
        )
        expect(await exists(plain)).toStrictEqual(true)
        expect((await readdir(vault)).filter((name) =>
            ['a.txt', 'dir'].includes(name)
        )).toStrictEqual([])
    })
    test('a lost plaintext directory is restored if requested', async () => {
        await writePlain('a.txt', 'a')
        await writePlain('dir/b.txt', 'b')
        await sync()

        await rm(plain, {force: true, recursive: true})
        const result = await synchronize({
            configurationDirectory,
            date: DATE,
            host: 'host',
            key,
            plainPath: plain,
            restoreEmptyPlaintext: true,
            vaultPath: vault
        })
        expect(result.warning).toStrictEqual(
            'The plaintext directory is empty, restoring it from the vault ' +
            'instead of deleting everything there.'
        )
        expect(result.unsealed).toStrictEqual(true)
        expect(result.actions.map(({type}) => type)).toStrictEqual(
            ['createDirectory', 'transfer', 'transfer']
        )
        expect(await readPlain('dir/b.txt')).toStrictEqual('b')
        expect(await readCipher('a.txt')).toStrictEqual('a')
        expect((await getState()).seal).toBeUndefined()
    })
    test('an empty vault is refused', async () => {
        await writePlain('a.txt', 'a')
        await writePlain('dir/b.txt', 'b')
        await sync()
        const stateBefore = await getState()

        // E.g. a cloud client which did not download anything yet.
        for (const name of ['a.txt', 'dir'])
            await rm(join(vault, name), {force: true, recursive: true})

        await expect(syncWith({maximalDeletionPercentage: 100})).rejects
            .toThrow(new MassDeletionError(
                'The vault is empty although 3 entries were synchronized ' +
                'before, nothing was changed (cloud client not synchronized ' +
                'yet or drive not mounted?). Synchronize with ' +
                '"--allow-mass-delete" if this is intended.'
            ))
        expect(await readPlain('dir/b.txt')).toStrictEqual('b')
        expect(await getState()).toStrictEqual(stateBefore)

        // Taken over by the vault again once it arrives.
        await writeCipher('a.txt', 'remote')
        expect(await sync()).toStrictEqual([
            {type: 'trash', path: 'dir/b.txt', side: 'plain'},
            {type: 'removeDirectory', path: 'dir', side: 'plain'},
            {type: 'transfer', path: 'a.txt', from: 'cipher'}
        ])
    })
    test('deleting most entries missing in the vault is refused', async () => {
        /**
         * Creates a file name for given index.
         * @param index - Index of the file.
         * @returns Zero padded file name.
         */
        const name = (index: number) => `file-${String(index).padStart(2, '0')}`
        for (let index = 0; index < 30; index++)
            await writePlain(name(index), 'x')
        await sync()

        // 11 of 30 (37%) are below 60%.
        for (let index = 0; index < 11; index++)
            await rm(join(vault, name(index)))
        expect((await syncWith({})).actions.filter(({type}) =>
            type === 'trash'
        )).toHaveLength(11)

        // 15 of the remaining 19 (79%) are above.
        for (let index = 11; index < 26; index++)
            await rm(join(vault, name(index)))
        await expect(syncWith({})).rejects.toThrow(
            '15 of 19 synchronized entries (79%) are missing in the vault, ' +
            'more than the allowed 60%'
        )
        expect(await exists(join(plain, name(11)))).toStrictEqual(true)
        expect((await syncWith({maximalDeletionPercentage: 80})).actions)
            .toHaveLength(15)

        // At most 10 deletions are never refused by percentage.
        for (let index = 26; index < 29; index++)
            await rm(join(vault, name(index)))
        expect((await syncWith({maximalDeletionPercentage: 0})).actions)
            .toHaveLength(3)
    })
    test('mass deletions are applied when allowed', async () => {
        await writePlain('a.txt', 'a')
        await sync()
        await rm(join(vault, 'a.txt'))

        await expect(syncWith({})).rejects.toThrow(MassDeletionError)
        const result = await syncWith({allowMassDeletion: true})
        expect(result.actions).toStrictEqual(
            [{type: 'trash', path: 'a.txt', side: 'plain'}]
        )
        expect(await exists(join(plain, 'a.txt'))).toStrictEqual(false)
    })
    test('failed restores keep the seal', async () => {
        await writePlain('a.txt', 'a')
        await syncWithResult(true)

        // Destroys the encrypted content, so decrypting fails.
        await writeFile(join(vault, 'a.txt'), 'corrupt')
        const result = await synchronize({
            configurationDirectory,
            date: DATE,
            host: 'host',
            key,
            plainPath: plain,
            vaultPath: vault
        })
        expect(result.failed).toHaveLength(1)
        expect(result.unsealed).toBeUndefined()
        expect((await getState()).seal).toStrictEqual('sealed')
        expect(await exists(join(vault, 'a.txt'))).toStrictEqual(true)
    })
    test('failed actions are not recorded and retried', async () => {
        await writePlain('a.txt', 'one')
        await sync()
        const synchronizedEntry = (await getState()).entries['a.txt']

        // E.g. a vault file the cloud has not completely synchronized yet.
        await writeFile(join(vault, 'a.txt'), 'partial')
        expect((await syncWith({})).failed).toHaveLength(1)
        expect((await getState()).entries['a.txt'])
            .toStrictEqual(synchronizedEntry)

        // Still failing instead of being treated as synchronized.
        expect((await syncWith({})).failed).toHaveLength(1)
        expect(await readPlain('a.txt')).toStrictEqual('one')

        // Applied as soon as the vault file is complete.
        await writeCipher('a.txt', 'two')
        expect(await sync()).toStrictEqual(
            [{type: 'transfer', path: 'a.txt', from: 'cipher'}]
        )
        expect(await readPlain('a.txt')).toStrictEqual('two')
    })
    test(
        'states of version 1 are taken over, unknown seals refused',
        async () => {
            await writePlain('a.txt', 'a')
            await sync()

            const path = join(
                getPairDirectory(plain, vault, configurationDirectory),
                STATE_FILE_NAME
            )
            const state = JSON.parse(
                await readFile(path, {encoding: 'utf-8'})
            ) as Record<string, unknown>
            expect(state.version).toStrictEqual(2)

            await writeFile(path, JSON.stringify({...state, version: 1}))
            expect(await loadState(
                getPairDirectory(plain, vault, configurationDirectory),
                plain,
                vault
            )).toStrictEqual({state: {...state, version: 2}})

            await writeFile(path, JSON.stringify({...state, seal: 'unknown'}))
            expect((await loadState(
                getPairDirectory(plain, vault, configurationDirectory),
                plain,
                vault
            )).warning).toContain('Ignoring unusable synchronization state')
        }
    )
    test('purgeTrash keeps entries for the configured time', async () => {
        const pairDirectory =
            getPairDirectory(plain, vault, configurationDirectory)
        const trash = join(pairDirectory, 'trash')
        const old = new Date(2026, 9, 1)
        const recent = new Date(2026, 10, 1)
        for (const date of [old, recent])
            await write(
                join(trash, date.toISOString().replace(/:/g, '-'), 'x'), ''
            )

        await purgeTrash(pairDirectory, 30, DATE)
        expect(await readdir(trash)).toStrictEqual(
            [recent.toISOString().replace(/:/g, '-')]
        )

        await purgeTrash(pairDirectory, 0, DATE)
        expect(await readdir(trash)).toStrictEqual([])
    })
})
