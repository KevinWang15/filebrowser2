import { localTarget, firstTarget } from './fixtures/targets.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink, stat, readdir, appendFile, rename, unlink, link } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../backend/app.ts'
import { CHUNK_SIZE, FULL_PERMISSIONS, READ_PERMISSIONS } from '../shared/types.ts'
import { uploadingPath } from '../backend/storage/paths.ts'
import { LocalStorage } from '../backend/storage/local.ts'

const digest = data => createHash('sha256').update(data).digest('hex')
const password = 'test-password-with-entropy'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'filebrowser-api-'))
  const options = { storageRoot: join(root,'files'), stateDirectory: join(root,'state') }
  let app = await createApp({stateDirectory:options.stateDirectory,chunkSize:options.chunkSize,smbEnabled:options.smbEnabled})
  let url = await app.listen({ host:'127.0.0.1',port:0 })
  t.after(async()=>{await app.close();await rm(root,{recursive:true,force:true})})
  let cookie = ''
  async function request(path, method='GET', body, extra={}) {
    const response = await fetch(url+'/api'+path,{method,headers:{'x-filebrowser-request':'1',...(body===undefined?{}:{'content-type':'application/json'}),...(path.includes('/files/content')?{connection:'close'}:{}),...(cookie?{cookie}:{}),...extra},body:body===undefined?undefined:JSON.stringify(body)})
    return response
  }
  const setup=await request('/setup','POST',{username:'admin',password,siteName:'Test workspace',target:localTarget(options.storageRoot)})
  assert.equal(setup.status,201,await setup.clone().text())
  cookie=setup.headers.get('set-cookie').split(';')[0]
  const user=await setup.json()
  const targetId = await firstTarget(request)
  return {root,options,user,targetId,request,get url(){return url},get cookie(){return cookie},set cookie(value){cookie=value},async restart(){await app.close();app=await createApp({stateDirectory:options.stateDirectory,chunkSize:options.chunkSize,smbEnabled:options.smbEnabled});url=await app.listen({host:'127.0.0.1',port:0})}}
}
async function initialize(f, name, data, directory='/') {
  const response=await f.request('/uploads','POST',{targetId: f.targetId, name,directory,size:data.length,lastModified:0,chunkSize:CHUNK_SIZE,hashes:data.length?[digest(data)]:[]})
  assert.equal(response.status,201,await response.clone().text())
  return response.json()
}
async function sendChunk(f,session,data,connections=1) {
  const response=await f.request(`/uploads/${session.id}/chunks/0/start`,'POST',{connections})
  assert.equal(response.status,200,await response.clone().text())
  const attempt=await response.json()
  const parts=await Promise.all(attempt.parts.map(p=>fetch(`${f.url}/api/uploads/${session.id}/attempts/${attempt.id}/parts/${p.index}`,{method:'PUT',headers:{cookie:f.cookie,'x-filebrowser-request':'1','content-type':'application/octet-stream'},body:data.subarray(p.offset,p.offset+p.size)})))
  for(const part of parts)assert.equal(part.status,204,await part.text())
  return attempt
}

test('setup is one-time; credentials, sessions, CSRF, and instance exclusion are enforced',async t=>{
  const f=await fixture(t)
  assert.equal((await f.request('/setup','POST',{username:'again',password,siteName:'Oops'})).status,409)
  const sessionCookie=f.cookie
  const noHeader=await fetch(f.url+`/api/targets/${f.targetId}/files/directories`,{method:'POST',headers:{cookie:sessionCookie,'content-type':'application/json'},body:JSON.stringify({directory:'/',name:'blocked'})})
  assert.equal(noHeader.status,403)
  assert.equal((await f.request(`/targets/${f.targetId}/files/directories`,'POST',{directory:'/',name:'blocked'},{origin:'https://attacker.example'})).status,403)
  await assert.rejects(createApp({stateDirectory:f.options.stateDirectory}),/Another Filebrowser process/)
  const second = await createApp({stateDirectory:join(f.root,'other-state')})
  const secondUrl = await second.listen({host:'127.0.0.1',port:0})
  const secondSetup = await fetch(secondUrl+'/api/setup',{method:'POST',headers:{'content-type':'application/json','x-filebrowser-request':'1'},body:JSON.stringify({username:'admin',password,siteName:'Other',target:localTarget(f.options.storageRoot)})})
  try {
    assert.equal(secondSetup.status,409)
    assert.equal((await secondSetup.json()).code,'STORAGE_BUSY')
  } finally { await second.close() }
  await f.restart()
  assert.equal((await f.request('/bootstrap')).status,200)
  assert.equal((await (await f.request('/bootstrap')).json()).user.username,'admin')
  await f.request('/auth/logout','POST')
  assert.equal((await f.request(`/targets/${f.targetId}/files`)).status,401)
  f.cookie=''
  assert.equal((await f.request('/auth/login','POST',{username:'admin',password:'incorrect'})).status,401)
  const login=await f.request('/auth/login','POST',{username:'ADMIN',password})
  assert.equal(login.status,200)
  f.cookie=login.headers.get('set-cookie').split(';')[0]
  assert.equal((await f.request('/auth/password','POST',{currentPassword:password,newPassword:'changed-password-long-enough'})).status,200)
  assert.equal((await f.request(`/targets/${f.targetId}/files`)).status,401)
  const saved=await readFile(join(f.root,'state','filebrowser.sqlite'))
  assert.ok(!saved.includes(Buffer.from(password)))
})

test('valid authentication does not exhaust the shared-IP limit or erase earlier failed attempts', async t => {
  const f = await fixture(t)
  for (let index = 0; index < 16; index++) {
    const login = await f.request('/auth/login', 'POST', { username: 'admin', password })
    assert.equal(login.status, 200, await login.clone().text())
  }
  assert.equal((await f.request('/auth/login', 'POST', { username: 'admin', password: 'incorrect' })).status, 401)
  assert.equal((await f.request('/auth/login', 'POST', { username: 'admin', password })).status, 200)
  for (let index = 0; index < 14; index++) {
    assert.equal((await f.request('/auth/login', 'POST', { username: 'admin', password: 'incorrect' })).status, 401)
  }
  const blocked = await f.request('/auth/login', 'POST', { username: 'admin', password })
  assert.equal(blocked.status, 429)
  assert.equal((await blocked.json()).code, 'RATE_LIMIT')
})

test('scopes, permission changes, symlinks, traversal, and last-admin protections',async t=>{
  const f=await fixture(t)
  await mkdir(join(f.root,'files','team'))
  await writeFile(join(f.root,'files','team','visible.txt'),'team')
  await writeFile(join(f.root,'files','private.txt'),'private')
  await symlink(join(f.root,'files','private.txt'),join(f.root,'files','team','escape.txt'))
  const create=await f.request('/admin/users','POST',{username:'reader',password,role:'user',grants: [{ targetId: f.targetId, scope: '/team', permissions: READ_PERMISSIONS }]})
  assert.equal(create.status,201,await create.clone().text())
  const user=await create.json()
  assert.equal((await f.request('/admin/users','POST',{username:'reader',password,role:'user',grants: [{ targetId: f.targetId, scope: '/team', permissions: READ_PERMISSIONS }]})).status,409)
  const adminCookie=f.cookie
  const login=await f.request('/auth/login','POST',{username:'reader',password})
  f.cookie=login.headers.get('set-cookie').split(';')[0]
  const list=await (await f.request(`/targets/${f.targetId}/files`)).json()
  assert.deepEqual(list.entries.map(e=>e.name),['visible.txt'])
  assert.equal(list.entries[0].path,'/visible.txt')
  assert.equal((await f.request(`/targets/${f.targetId}/files?path=`+encodeURIComponent('/../'))).status,400)
  assert.equal((await f.request(`/targets/${f.targetId}/files?path=`+encodeURIComponent('/.filebrowser-uploads'))).status,404)
  assert.equal((await f.request(`/targets/${f.targetId}/files/content?path=/escape.txt`)).status,403)
  assert.equal((await f.request(`/targets/${f.targetId}/files/content?path=/private.txt`)).status,404)
  assert.equal((await f.request(`/targets/${f.targetId}/files/directories`,'POST',{directory:'/',name:'nope'})).status,403)
  assert.equal((await f.request('/admin/users')).status,403)
  const content=await f.request(`/targets/${f.targetId}/files/content?path=/visible.txt`,'GET',undefined,{range:'bytes=1-2'})
  assert.equal(content.status,206);assert.equal(await content.text(),'ea')
  assert.equal((await f.request(`/targets/${f.targetId}/files/content?path=/visible.txt`,'GET',undefined,{range:'bytes=4-'})).status,416)
  const readerCookie=f.cookie;f.cookie=adminCookie
  assert.equal((await f.request('/admin/users/'+user.id,'PATCH',{username:'reader',role:'user',grants: [{ targetId: f.targetId, scope: '/team', permissions: READ_PERMISSIONS }],disabled:true})).status,200)
  f.cookie=readerCookie;assert.equal((await f.request(`/targets/${f.targetId}/files`)).status,401);f.cookie=adminCookie
  const demote=await f.request('/admin/users/'+f.user.id,'PATCH',{username:'admin',role:'user',grants: [{ targetId: f.targetId, scope: '/', permissions: FULL_PERMISSIONS }],disabled:false})
  assert.equal(demote.status,409)
})

test('folder upload directory creation reuses directories safely and retains strict ordinary creation', async t => {
  const f = await fixture(t), endpoint = `/targets/${f.targetId}/files/directories`
  const body = { directory: '/', name: 'Project', existOk: true }
  assert.equal((await f.request(endpoint, 'POST', body)).status, 200)
  await writeFile(join(f.options.storageRoot, 'Project', 'unrelated.txt'), 'keep this')
  const session = await initialize(f, 'pending.txt', Buffer.from('pending'), '/Project')
  assert.equal((await f.request(endpoint, 'POST', body)).status, 200, 'existing folders with active child transfers are reusable')
  assert.equal((await f.request(endpoint, 'POST', { directory: '/', name: 'Project' })).status, 409)
  assert.equal((await f.request(endpoint, 'POST', { directory: '/Project', name: 'Nested', existOk: true })).status, 200)
  const conflict = await f.request(endpoint, 'POST', { directory: '/Project', name: 'unrelated.txt', existOk: true })
  assert.equal(conflict.status, 409); assert.equal((await conflict.json()).code, 'DESTINATION_EXISTS')
  assert.equal(await readFile(join(f.options.storageRoot, 'Project', 'unrelated.txt'), 'utf8'), 'keep this')
  for (const name of ['../escape', '..', 'bad\\name']) assert.equal((await f.request(endpoint, 'POST', { ...body, name })).status, 400)
  await mkdir(join(f.root, 'outside'))
  await symlink(join(f.root, 'outside'), join(f.options.storageRoot, 'escape'))
  assert.equal((await f.request(endpoint, 'POST', { ...body, name: 'escape' })).status, 403)
  assert.equal((await f.request(`/uploads/${session.id}`, 'DELETE')).status, 200)
})

test('folder deletion recursively removes nested files and empty folders while preserving siblings', async t => {
  const f = await fixture(t), root = f.options.storageRoot
  await mkdir(join(root, 'Project', 'Nested', 'Empty'), { recursive: true })
  await writeFile(join(root, 'Project', 'Nested', '文件 #1.uploading'), 'ordinary completed file')
  await writeFile(join(root, 'Project', '.dotfile'), 'dotfile')
  await writeFile(join(root, 'Project-other.txt'), 'keep sibling')
  await Promise.all(Array.from({ length: 130 }, (_, i) => writeFile(join(root, 'Project', `${i}.txt`), 'delete')))
  const response = await f.request(`/targets/${f.targetId}/files?path=/Project`, 'DELETE')
  assert.equal(response.status, 200, await response.clone().text())
  await assert.rejects(stat(join(root, 'Project')), { code: 'ENOENT' })
  assert.equal(await readFile(join(root, 'Project-other.txt'), 'utf8'), 'keep sibling')
  assert.equal((await f.request(`/targets/${f.targetId}/files?path=/`, 'DELETE')).status, 400)
})

test('recursive deletion removes dot directories, preserves unfinished uploads, and never follows symlinks', async t => {
  const f = await fixture(t), root = f.options.storageRoot, endpoint = `/targets/${f.targetId}/files?path=/Project`
  await mkdir(join(root, 'Project', 'Nested'), { recursive: true })
  await writeFile(join(root, 'Project', 'keep.txt'), 'untouched while upload is retained')
  const session = await initialize(f, 'pending.txt', Buffer.from('pending'), '/Project/Nested')
  const busy = await f.request(endpoint, 'DELETE')
  assert.equal(busy.status, 409); assert.equal((await busy.json()).code, 'DESTINATION_BUSY')
  assert.equal(await readFile(join(root, 'Project', 'keep.txt'), 'utf8'), 'untouched while upload is retained')
  assert.equal((await f.request(`/uploads/${session.id}`, 'DELETE')).status, 200)
  await mkdir(join(root, 'Project', '.filebrowser-private'))
  await writeFile(join(root, 'Project', '.filebrowser-private', 'secret'), 'private state')
  await writeFile(join(f.root, 'outside.txt'), 'outside the target')
  await symlink(join(f.root, 'outside.txt'), join(root, 'Project', 'escape'))
  const protectedFolder = await f.request(endpoint, 'DELETE')
  assert.equal(protectedFolder.status, 409)
  assert.match((await protectedFolder.json()).message, /unsupported/)
  await assert.rejects(stat(join(root,'Project','.filebrowser-private')),{code:'ENOENT'})
  assert.equal(await readFile(join(f.root, 'outside.txt'), 'utf8'), 'outside the target')
})

test('recursive deletion needs only delete permission within scope and rejects read-only access', async t => {
  const f = await fixture(t), root = f.options.storageRoot
  await mkdir(join(root, 'team', 'Project', 'Nested'), { recursive: true })
  await writeFile(join(root, 'team', 'Project', 'Nested', 'file.txt'), 'delete')
  await writeFile(join(root, 'outside.txt'), 'keep')
  const permissions = Object.fromEntries(Object.keys(FULL_PERMISSIONS).map(name => [name, name === 'delete']))
  const created = await f.request('/admin/users', 'POST', { username: 'deleter', password, role: 'user', grants: [{ targetId: f.targetId, scope: '/team', permissions }] })
  assert.equal(created.status, 201)
  const adminCookie = f.cookie
  const login = await f.request('/auth/login', 'POST', { username: 'deleter', password })
  f.cookie = login.headers.get('set-cookie').split(';')[0]
  assert.equal((await f.request(`/targets/${f.targetId}/files`)).status, 403)
  assert.equal((await f.request(`/targets/${f.targetId}/files?path=/Project`, 'DELETE')).status, 200)
  await assert.rejects(stat(join(root, 'team', 'Project')), { code: 'ENOENT' })
  assert.equal((await f.request(`/targets/${f.targetId}/files?path=/`, 'DELETE')).status, 400)
  assert.equal((await f.request(`/targets/${f.targetId}/files?path=/../outside.txt`, 'DELETE')).status, 400)
  assert.equal(await readFile(join(root, 'outside.txt'), 'utf8'), 'keep')
  f.cookie = adminCookie
  await mkdir(join(f.root, 'readonly', 'Project'), { recursive: true })
  await writeFile(join(f.root, 'readonly', 'Project', 'file.txt'), 'keep readonly')
  const target = await (await f.request('/admin/targets', 'POST', { ...localTarget(join(f.root, 'readonly')), name: 'Readonly', readOnly: true })).json()
  assert.equal((await f.request(`/targets/${target.id}/files?path=/Project`, 'DELETE')).status, 403)
  assert.equal(await readFile(join(f.root, 'readonly', 'Project', 'file.txt'), 'utf8'), 'keep readonly')
})

test('recursive deletion stops when permissions are revoked between child mutations', async t => {
  const f = await fixture(t), root = f.options.storageRoot
  await mkdir(join(root, 'Project'))
  await writeFile(join(root, 'Project', 'a.txt'), 'first')
  await writeFile(join(root, 'Project', 'b.txt'), 'must remain')
  const created = await (await f.request('/admin/users', 'POST', { username: 'deleter', password, role: 'user', grants: [{ targetId: f.targetId, scope: '/', permissions: FULL_PERMISSIONS }] })).json()
  const adminCookie = f.cookie
  const login = await f.request('/auth/login', 'POST', { username: 'deleter', password })
  f.cookie = login.headers.get('set-cookie').split(';')[0]
  const remove = LocalStorage.prototype.remove
  t.mock.method(LocalStorage.prototype, 'remove', async function(path, authorize) {
    await remove.call(this, path, authorize)
    const changed = await f.request('/admin/users/' + created.id, 'PATCH', { username: created.username, role: 'user', disabled: false, grants: [{ targetId: f.targetId, scope: '/', permissions: READ_PERMISSIONS }] }, { cookie: adminCookie })
    assert.equal(changed.status, 200)
  })
  assert.equal((await f.request(`/targets/${f.targetId}/files?path=/Project`, 'DELETE')).status, 401)
  await assert.rejects(stat(join(root, 'Project', 'a.txt')), { code: 'ENOENT' })
  assert.equal(await readFile(join(root, 'Project', 'b.txt'), 'utf8'), 'must remain')
})

test('folder directory reuse requires create permission and respects scopes without requiring read', async t => {
  const f = await fixture(t), endpoint = `/targets/${f.targetId}/files/directories`
  await mkdir(join(f.options.storageRoot, 'team', 'Existing'), { recursive: true })
  const permissions = { ...FULL_PERMISSIONS, read: false, download: false, rename: false, delete: false }
  const userResponse = await f.request('/admin/users', 'POST', { username: 'folder-writer', password, role: 'user', grants: [{ targetId: f.targetId, scope: '/team', permissions }] })
  assert.equal(userResponse.status, 201)
  const user = await userResponse.json(), adminCookie = f.cookie
  const login = await f.request('/auth/login', 'POST', { username: 'folder-writer', password })
  f.cookie = login.headers.get('set-cookie').split(';')[0]
  const body = { directory: '/', name: 'Existing', existOk: true }
  assert.equal((await f.request(`/targets/${f.targetId}/files`)).status, 403)
  assert.equal((await f.request(endpoint, 'POST', body)).status, 200)
  assert.equal((await f.request(endpoint, 'POST', { ...body, directory: '/Existing', name: 'Nested' })).status, 200)
  assert.ok((await stat(join(f.options.storageRoot, 'team', 'Existing', 'Nested'))).isDirectory())
  await assert.rejects(stat(join(f.options.storageRoot, 'Existing')), { code: 'ENOENT' })
  assert.equal((await f.request(endpoint, 'POST', { ...body, directory: '/../' })).status, 400)
  f.cookie = adminCookie
  assert.equal((await f.request('/admin/users/' + user.id, 'PATCH', { username: user.username, role: 'user', disabled: false, grants: [{ targetId: f.targetId, scope: '/team', permissions: { ...permissions, create: false } }] })).status, 200)
  const deniedLogin = await f.request('/auth/login', 'POST', { username: user.username, password })
  f.cookie = deniedLogin.headers.get('set-cookie').split(';')[0]
  assert.equal((await f.request(endpoint, 'POST', body)).status, 403, 'even existing folders require create permission')
  f.cookie = adminCookie
  await mkdir(join(f.root, 'readonly'))
  const readonly = await f.request('/admin/targets', 'POST', { ...localTarget(join(f.root, 'readonly')), name: 'Readonly', readOnly: true })
  assert.equal(readonly.status, 201)
  const target = await readonly.json()
  assert.equal((await f.request(`/targets/${target.id}/files/directories`, 'POST', body)).status, 403)
})

test('unsupported native filenames do not prevent browsing addressable files',async t=>{
  const f=await fixture(t)
  for(const name of ['visible.txt','notes\\draft.txt','line\nbreak.txt'])await writeFile(join(f.options.storageRoot,name),'fixture')
  await mkdir(join(f.options.storageRoot,'folder\\unsupported'))
  await mkdir(join(f.options.storageRoot,'addressable'))
  const response=await f.request(`/targets/${f.targetId}/files`)
  assert.equal(response.status,200,await response.clone().text())
  assert.deepEqual((await response.json()).entries.map(entry=>entry.name),['.filebrowser-uploads','addressable','.filebrowser-lock','.filebrowser-lock-journal','visible.txt'])
  assert.equal(await(await f.request(`/targets/${f.targetId}/files/content?path=/visible.txt`)).text(),'fixture')
  assert.equal((await f.request(`/targets/${f.targetId}/files/content?path=`+encodeURIComponent('/notes\\draft.txt'))).status,400)
})

test('inaccessible child entries do not prevent browsing their parent', async t => {
  const f = await fixture(t)
  await mkdir(join(f.options.storageRoot, '.gvfs'))
  await writeFile(join(f.options.storageRoot, 'visible.txt'), 'fixture')
  let code = 'EACCES'
  const entry = LocalStorage.prototype.entry
  t.mock.method(LocalStorage.prototype, 'entry', function(path, info) {
    if (path === '/.gvfs') throw Object.assign(new Error('Storage access was denied'), { code })
    return entry.call(this, path, info)
  })
  for (code of ['EACCES', 'EPERM']) {
    const response = await f.request(`/targets/${f.targetId}/files`)
    assert.equal(response.status, 200, await response.clone().text())
    const entries = (await response.json()).entries
    assert.ok(entries.some(entry => entry.name === 'visible.txt'))
    assert.ok(!entries.some(entry => entry.name === '.gvfs'))
  }
})

test('HEAD downloads return file and range metadata without reading the payload',async t=>{
  const f=await fixture(t),data=Buffer.from('metadata without a payload read')
  await writeFile(join(f.options.storageRoot,'file #1.txt'),data)
  const opened=t.mock.method(LocalStorage.prototype,'open')
  const path=`/targets/${f.targetId}/files/content?path=`+encodeURIComponent('/file #1.txt')
  const head=await f.request(path,'HEAD')
  assert.equal(head.status,200);assert.equal(await head.text(),'')
  assert.equal(head.headers.get('content-length'),String(data.length))
  assert.equal(head.headers.get('accept-ranges'),'bytes')
  assert.match(head.headers.get('content-disposition'),/file%20%231.txt/)
  const range=await f.request(path,'HEAD',undefined,{range:'bytes=2-5'})
  assert.equal(range.status,206);assert.equal(await range.text(),'')
  assert.equal(range.headers.get('content-length'),'4')
  assert.equal(range.headers.get('content-range'),`bytes 2-5/${data.length}`)
  assert.equal((await f.request(path,'HEAD',undefined,{range:'bytes=999999-'})).status,416)
  assert.equal(opened.mock.callCount(),0,'HEAD must not open or scan the file payload')
  const get=await f.request(path,'GET',undefined,{range:'bytes=2-5'})
  assert.equal(get.status,206);assert.deepEqual(Buffer.from(await get.arrayBuffer()),data.subarray(2,6))
  assert.equal(opened.mock.callCount(),1)
})

test('text previews enforce the shared type and size limits while ordinary downloads remain available', async t => {
  const f = await fixture(t), base = `/targets/${f.targetId}/files/content`
  const fixtures = [['notes.TXT', 1024 * 1024, 200], ['large.txt', 1024 * 1024 + 1, 400], ['program.exe', 10, 400], ['notes.txt.uploading', 10, 400]]
  for (const [name, size, expected] of fixtures) {
    await writeFile(join(f.options.storageRoot, name), Buffer.alloc(size, 0x61))
    const preview = await f.request(base + '?preview=1&path=' + encodeURIComponent('/' + name), 'HEAD')
    assert.equal(preview.status, expected, name)
    if (expected === 200) assert.equal(preview.headers.get('content-type'), 'text/plain; charset=utf-8')
    const download = await f.request(base + '?path=' + encodeURIComponent('/' + name), 'HEAD')
    assert.equal(download.status, 200, name)
    assert.equal(download.headers.get('content-length'), String(size))
  }
})

test('multi-connection chunks verify, append once, survive lost acknowledgments, and publish without a copy',async t=>{
  const f=await fixture(t)
  const data=Buffer.from('A robust resumable upload across four independent connections.'.repeat(2000))
  const session=await initialize(f,'payload.txt',data)
  const duplicate=await initialize(f,'payload.txt',data)
  assert.equal(duplicate.id,session.id)
  assert.equal((await f.request(`/uploads/${session.id}/chunks/1/start`,'POST',{connections:1})).status,409)
  const attempt=await sendChunk(f,session,data,4)
  const stage=join(f.root,'files','.filebrowser-uploads',session.id)
  assert.equal((await stat(join(stage,'target.uploading'))).size,0)
  const commit=await f.request(`/uploads/${session.id}/chunks/0/commit`,'POST',{attemptId:attempt.id})
  assert.equal(commit.status,200,await commit.clone().text())
  assert.equal((await commit.json()).committedBytes,data.length)
  const inode=(await stat(join(stage,'target.uploading'))).ino
  const repeat=await f.request(`/uploads/${session.id}/chunks/0/commit`,'POST',{attemptId:attempt.id})
  assert.equal(repeat.status,200)
  assert.equal((await stat(join(stage,'target.uploading'))).size,data.length)
  assert.deepEqual(await readdir(stage),['destination.json','target.uploading'])
  await f.restart()
  const saved=await (await f.request(`/uploads/${session.id}`)).json()
  assert.equal(saved.nextChunk,1)
  const done=await f.request(`/uploads/${session.id}/complete`,'POST')
  assert.equal(done.status,200,await done.clone().text())
  assert.equal((await done.json()).status,'completed')
  assert.equal((await stat(join(f.root,'files','payload.txt'))).ino,inode)
  assert.deepEqual(await readFile(join(f.root,'files','payload.txt')),data)
  assert.equal((await f.request(`/uploads/${session.id}/complete`,'POST')).status,200)
  assert.deepEqual(await readdir(join(f.root,'files','.filebrowser-uploads')),[])
  const empty=await initialize(f,'empty.txt',Buffer.alloc(0))
  assert.equal(empty.totalChunks,0)
  assert.equal((await f.request(`/uploads/${empty.id}/complete`,'POST')).status,200)
  assert.equal((await stat(join(f.root,'files','empty.txt'))).size,0)
})

test('bad checksums, incomplete parts, stale attempts, and restart tails roll back the whole chunk',async t=>{
  const f=await fixture(t)
  const data=Buffer.from('This is the correct content.')
  const session=await initialize(f,'recover.txt',data)
  let attempt=await sendChunk(f,session,Buffer.alloc(data.length,1),2)
  const bad=await f.request(`/uploads/${session.id}/chunks/0/commit`,'POST',{attemptId:attempt.id})
  assert.equal(bad.status,422)
  let current=await (await f.request(`/uploads/${session.id}`)).json()
  assert.equal(current.committedBytes,0)
  const stage=join(f.root,'files','.filebrowser-uploads',session.id)
  assert.equal((await stat(join(stage,'target.uploading'))).size,0)
  assert.deepEqual(await readdir(stage),['destination.json','target.uploading'])
  attempt=await (await f.request(`/uploads/${session.id}/chunks/0/start`,'POST',{connections:2})).json()
  const short=await fetch(`${f.url}/api/uploads/${session.id}/attempts/${attempt.id}/parts/0`,{method:'PUT',headers:{cookie:f.cookie,'x-filebrowser-request':'1','content-type':'application/octet-stream'},body:Buffer.from('x')})
  assert.equal(short.status,400)
  assert.equal((await f.request(`/uploads/${session.id}/chunks/0/commit`,'POST',{attemptId:attempt.id})).status,409)
  const old=attempt.id
  await sendChunk(f,session,data,1)
  const stale=await fetch(`${f.url}/api/uploads/${session.id}/attempts/${old}/parts/0`,{method:'PUT',headers:{cookie:f.cookie,'x-filebrowser-request':'1','content-type':'application/octet-stream'},body:data})
  assert.equal(stale.status,409)
  await appendFile(join(stage,'target.uploading'),'uncommitted tail after a simulated crash')
  await f.restart()
  assert.equal((await stat(join(stage,'target.uploading'))).size,0)
  assert.deepEqual(await readdir(stage),['destination.json','target.uploading'])
  current=await (await f.request(`/uploads/${session.id}`)).json()
  assert.equal(current.nextChunk,0)
  attempt=await sendChunk(f,session,data,4)
  assert.equal((await f.request(`/uploads/${session.id}/chunks/0/commit`,'POST',{attemptId:attempt.id})).status,200)
  await writeFile(join(f.root,'files','recover.txt'),'existing file')
  assert.equal((await f.request(`/uploads/${session.id}/complete`,'POST')).status,409)
  assert.equal(await readFile(join(f.root,'files','recover.txt'),'utf8'),'existing file')
  await rm(join(f.root,'files','recover.txt'))
  assert.equal((await f.request(`/uploads/${session.id}/complete`,'POST')).status,200)
  assert.deepEqual(await readFile(join(f.root,'files','recover.txt')),data)
})

test('visible .uploading files share their stage inode, report committed bytes, and cannot be read or mutated',async t=>{
  const f=await fixture(t)
  await mkdir(join(f.root,'files','team'))
  const data=Buffer.from('Verified content for a visible pending file.')
  const session=await initialize(f,'visible.txt',data,'/team')
  const pending=join(f.root,'files','team','visible.txt.uploading')
  const stage=join(f.root,'files','.filebrowser-uploads',session.id,'target.uploading')
  const inode=(await stat(stage)).ino
  assert.equal((await stat(pending)).ino,inode)
  assert.equal((await stat(pending)).size,0)
  await assert.rejects(stat(join(f.root,'files','team','visible.txt')),{code:'ENOENT'})
  let entries=(await(await f.request(`/targets/${f.targetId}/files?path=/team`)).json()).entries
  assert.deepEqual(entries.map(e=>[e.name,e.uploading,e.size]),[['visible.txt.uploading',true,0]])
  for(const query of ['','&preview=1'])assert.equal((await f.request(`/targets/${f.targetId}/files/content?path=/team/visible.txt.uploading`+query)).status,409)
  for(const path of ['/team/visible.txt.uploading','/team/visible.txt','/team']) {
    assert.equal((await f.request(`/targets/${f.targetId}/files?path=`+encodeURIComponent(path),'DELETE')).status,409)
    assert.equal((await f.request(`/targets/${f.targetId}/files`,'PATCH',{path,name:'moved'})).status,409)
  }
  assert.equal((await f.request(`/targets/${f.targetId}/files/directories`,'POST',{directory:'/team',name:'visible.txt.uploading'})).status,409)
  const collision=await f.request('/uploads','POST',{targetId: f.targetId, name:'visible.txt.uploading',directory:'/team',size:0,lastModified:0,chunkSize:CHUNK_SIZE,hashes:[]})
  assert.equal(collision.status,409)
  const attempt=await sendChunk(f,session,data,4)
  assert.equal((await stat(pending)).size,0)
  assert.equal((await f.request(`/uploads/${session.id}/chunks/0/commit`,'POST',{attemptId:attempt.id})).status,200)
  assert.deepEqual(await readFile(pending),data)
  // A crash tail must not be advertised as acknowledged upload progress.
  await appendFile(stage,'uncommitted')
  entries=(await(await f.request(`/targets/${f.targetId}/files?path=/team`)).json()).entries
  assert.equal(entries[0].size,data.length)
  await f.restart()
  assert.equal((await stat(pending)).size,data.length)
  assert.equal((await f.request(`/uploads/${session.id}/complete`,'POST')).status,200)
  await assert.rejects(stat(pending),{code:'ENOENT'})
  assert.equal((await stat(join(f.root,'files','team','visible.txt'))).ino,inode)
  entries=(await(await f.request(`/targets/${f.targetId}/files?path=/team`)).json()).entries
  assert.equal(entries[0].name,'visible.txt');assert.equal(entries[0].uploading,undefined)
  assert.deepEqual(Buffer.from(await(await f.request(`/targets/${f.targetId}/files/content?path=/team/visible.txt`)).arrayBuffer()),data)
})

test('suffix collisions preserve unrelated files; canceled transfers release both names without deleting replacements',async t=>{
  const f=await fixture(t)
  const data=Buffer.from('Canceling must retain unrelated host files.')
  const manifest={targetId: f.targetId, name:'collision.txt',directory:'/',size:data.length,lastModified:0,chunkSize:CHUNK_SIZE,hashes:[digest(data)]}
  const pending=join(f.root,'files','collision.txt.uploading')
  await writeFile(pending,'existing suffix file')
  assert.equal((await f.request('/uploads','POST',manifest)).status,409)
  assert.equal(await readFile(pending,'utf8'),'existing suffix file')
  await unlink(pending)
  const session=await initialize(f,manifest.name,data)
  await unlink(pending)
  await writeFile(pending,'host replacement')
  assert.equal((await f.request(`/uploads/${session.id}`,'DELETE')).status,200)
  assert.equal(await readFile(pending,'utf8'),'host replacement')
  assert.deepEqual(await readdir(join(f.root,'files','.filebrowser-uploads')),[])
  assert.equal((await f.request(`/targets/${f.targetId}/files/content?path=/collision.txt.uploading`)).status,200)
  // Cancel is idempotent, even when that filename has subsequently been reused.
  assert.equal((await f.request(`/uploads/${session.id}`,'DELETE')).status,200)
  assert.equal(await readFile(pending,'utf8'),'host replacement')
  await unlink(pending)
  const next=await initialize(f,manifest.name,data)
  assert.equal((await f.request(`/uploads/${next.id}`,'DELETE')).status,200)
  await assert.rejects(stat(pending),{code:'ENOENT'})
})

test('a lost public upload alias is restored on restart without copying',async t=>{
  const f=await fixture(t)
  const data=Buffer.from('Existing transfers retain exactly the same verified bytes.')
  const session=await initialize(f,'restored.txt',data)
  const attempt=await sendChunk(f,session,data)
  assert.equal((await f.request(`/uploads/${session.id}/chunks/0/commit`,'POST',{attemptId:attempt.id})).status,200)
  const stage=join(f.root,'files','.filebrowser-uploads',session.id)
  const pending=join(f.root,'files','restored.txt.uploading')
  const inode=(await stat(pending)).ino
  await unlink(pending)
  await unlink(join(stage,'destination.json'))
  await f.restart()
  assert.equal((await stat(pending)).ino,inode)
  assert.deepEqual(await readFile(pending),data)
  assert.equal((await(await f.request(`/uploads/${session.id}`)).json()).nextChunk,1)
  await unlink(pending)
  await f.restart()
  assert.equal((await stat(pending)).ino,inode)
  assert.equal((await f.request(`/uploads/${session.id}/complete`,'POST')).status,200)
})

test('255-byte Unicode names and completed files ending .uploading remain supported',async t=>{
  const f=await fixture(t)
  const longName='文'.repeat(85)
  const alias=uploadingPath('/'+longName)
  assert.ok(Buffer.byteLength(alias.slice(1))<=255)
  assert.match(alias,/\.uploading$/)
  const session=await initialize(f,longName,Buffer.alloc(0))
  assert.equal((await f.request(`/uploads/${session.id}/complete`,'POST')).status,200)
  assert.equal((await stat(join(f.root,'files',longName))).size,0)
  await assert.rejects(stat(join(f.root,'files',alias)),{code:'ENOENT'})
  const ordinary=await initialize(f,'normal.uploading',Buffer.alloc(0))
  assert.equal((await f.request(`/uploads/${ordinary.id}/complete`,'POST')).status,200)
  const entry=(await(await f.request(`/targets/${f.targetId}/files`)).json()).entries.find(e=>e.name==='normal.uploading')
  assert.equal(entry.uploading,undefined)
  assert.equal((await f.request(`/targets/${f.targetId}/files/content?path=/normal.uploading`)).status,200)
})

test('orphan cleanup removes abandoned aliases but preserves suffix-named completed files sharing the old inode',async t=>{
  const f=await fixture(t)
  const storage=new LocalStorage(join(f.root,'files'))
  const orphan='aa000000-0000-4000-8000-000000000001'
  const orphanInode=await storage.createStage(orphan,'/orphan.txt')
  await storage.restoreStage(orphan,'/orphan.txt',orphanInode)
  await f.restart()
  await assert.rejects(stat(join(f.root,'files','orphan.txt.uploading')),{code:'ENOENT'})
  const interrupted='aa000000-0000-4000-8000-000000000002'
  await storage.createStage(interrupted,'/never-exposed.txt')
  await writeFile(join(f.root,'files','.filebrowser-uploads',interrupted,'destination.json'),'{"dest')
  await f.restart()
  await assert.rejects(stat(join(f.root,'files','.filebrowser-uploads',interrupted)),{code:'ENOENT'})
  const session=await initialize(f,'finished.txt',Buffer.alloc(0))
  assert.equal((await f.request(`/uploads/${session.id}/complete`,'POST')).status,200)
  // Simulate a completed stage awaiting cleanup and a later user rename.
  const stage=join(f.root,'files','.filebrowser-uploads',session.id)
  await mkdir(stage)
  await link(join(f.root,'files','finished.txt'),join(stage,'target.uploading'))
  await writeFile(join(stage,'destination.json'),JSON.stringify({destination:'/finished.txt'}))
  await rename(join(f.root,'files','finished.txt'),join(f.root,'files','finished.txt.uploading'))
  await f.restart()
  assert.equal((await stat(join(f.root,'files','finished.txt.uploading'))).size,0)
  assert.deepEqual(await readdir(join(f.root,'files','.filebrowser-uploads')),[])
})
