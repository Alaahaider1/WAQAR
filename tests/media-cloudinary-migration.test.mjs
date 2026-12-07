import test from 'node:test';
import assert from 'node:assert/strict';
import {
  loadMigrationRows, mediaPublicId, migrateOne, parseMediaMigrationArgs, persistCloudinaryReference,
  rollbackOne, sourceSha256, uploadOrReuseAsset, validateCloudinaryResource,
} from '../scripts/migrate-media-to-cloudinary.mjs';

const bytes = Buffer.from('test-image-bytes');
const hash = sourceSha256(bytes);
const row = { id: '11111111-1111-4111-8111-111111111111', product_id: '22222222-2222-4222-8222-222222222222', url: 'data:image/png;base64,dGVzdC1pbWFnZS1ieXRlcw==' };
const cloudUrl = (id, type='image') => `https://res.cloudinary.com/demo/${type}/upload/v123/${id}.${type === 'video' ? 'mp4' : 'png'}`;
function resource(kind, id, sourceBytes=bytes, srcHash=hash) { return { resource_type:kind==='ugc'?'video':'image', public_id:id, secure_url:cloudUrl(id,kind==='ugc'?'video':'image'), bytes:sourceBytes.length, format:kind==='ugc'?'mp4':'png', context:{custom:{source_sha256:srcHash}} }; }
function clientFor({existing=null,uploadError=null}={}) { let uploads=0;return { get uploads(){return uploads;},api:{async resource(){if(existing)return existing;const e=new Error('missing');e.http_code=404;throw e;}},uploader:{upload_stream(_opts,cb){uploads++;return {end(){cb(uploadError??null,existing??resource('product',_opts.public_id));}};}}}; }

test('stable IDs include kind, record ID, and source hash and use correct product RPC-compatible ID',()=>{
  const id=mediaPublicId('product',row.product_id,hash,row.url);
  assert.equal(id,`waqar/migrated/products/${row.product_id}/${sourceSha256(Buffer.from(row.url)).slice(0,20)}`);
  for (const [kind,folder] of [['category','categories'],['feedback','customer-feedback'],['ugc','ugc-videos']]) {
    assert.equal(mediaPublicId(kind,row.id,hash),`waqar/migrated/${folder}/${row.id}/${hash}`);
  }
  assert.match(mediaPublicId('ugc',row.id,hash),new RegExp(`ugc-videos/${row.id}/${hash}`));
});

test('product RPC receives SHA-256 of the exact stored source URL string',async()=>{
  let rpcCall;const publicId=mediaPublicId('product',row.product_id,hash,row.url);
  const db={async rpc(name,args){rpcCall={name,args};return {data:true,error:null};},from(){return {select(){return this;},eq(){return this;},async maybeSingle(){return {data:{...row,url:cloudUrl(publicId),cloudinary_id:publicId},error:null};}};}};
  const asset={secureUrl:cloudUrl(publicId),publicId,sourceRecordSha256:sourceSha256(Buffer.from(row.url))};
  const ok=await persistCloudinaryReference({kind:'product',row,sourceValue:row.url,asset,db});
  assert.equal(ok,true);
  assert.equal(rpcCall.name,'persist_cloudinary_product_image');
  assert.equal(rpcCall.args.p_source_sha256,sourceSha256(Buffer.from(row.url)));
  assert.equal(rpcCall.args.p_cloudinary_id,`waqar/migrated/products/${row.product_id}/${rpcCall.args.p_source_sha256.slice(0,20)}`);
});

test('existing matching asset is reused without duplicate upload; changed source hash stops',async()=>{
  const id=mediaPublicId('product',row.product_id,hash,row.url), existing=resource('product',id);
  const client=clientFor({existing});
  const asset=await uploadOrReuseAsset({kind:'product',recordId:row.product_id,bytes,contentType:'image/png',sourceRecordValue:row.url,cloudinaryClient:client,fetchImpl:async()=>new Response(null,{status:200,headers:{'content-type':'image/png'}})});
  assert.equal(asset.status,'verified');assert.equal(client.uploads,0);
  await assert.rejects(()=>uploadOrReuseAsset({kind:'product',recordId:row.product_id,bytes,contentType:'image/png',sourceRecordValue:row.url,cloudinaryClient:clientFor({existing:resource('product',id,bytes,'0'.repeat(64))}),fetchImpl:async()=>new Response(null,{status:200,headers:{'content-type':'image/png'}})}),/fingerprint/);
});

test('dry run never uploads or persists and reports missing destination',async()=>{
  const client=clientFor();let writes=0;
  const result=await migrateOne({kind:'product',row,sourceValue:row.url,bytes,contentType:'image/png',db:{},cloudinaryClient:client,apply:false,persist:async()=>{writes++;return true;}});
  assert.equal(result.status,'dry-run');assert.equal(result.asset.status,'missing-cloudinary-asset');assert.equal(client.uploads,0);assert.equal(writes,0);
});

test('upload failure stops before database persistence',async()=>{
  const client=clientFor({uploadError:new Error('upload failed')});let writes=0;
  await assert.rejects(()=>migrateOne({kind:'product',row,sourceValue:row.url,bytes,contentType:'image/png',db:{},cloudinaryClient:client,apply:true,persist:async()=>{writes++;return true;}}),/upload failed/);
  assert.equal(writes,0);
});

test('persistence failure after upload is surfaced and source remains available',async()=>{
  let stored=null,uploads=0,writes=0;
  const client={api:{async resource(){if(stored)return stored;const e=new Error('missing');e.http_code=404;throw e;}},uploader:{upload_stream(options,callback){uploads++;stored=resource('product',options.public_id);callback(null,stored);return{end(){}};}}};
  const head=async()=>new Response(null,{status:200,headers:{'content-type':'image/png'}});
  await assert.rejects(()=>migrateOne({kind:'product',row,sourceValue:row.url,bytes,contentType:'image/png',db:{},cloudinaryClient:client,fetchImpl:head,apply:true,persist:async()=>{writes++;return false;}}),/Compare-and-swap failed/);
  assert.equal(writes,1);
  assert.equal(uploads,1);
  assert.equal(row.url,'data:image/png;base64,dGVzdC1pbWFnZS1ieXRlcw==');
  const resumed=await migrateOne({kind:'product',row,sourceValue:row.url,bytes,contentType:'image/png',db:{},cloudinaryClient:client,fetchImpl:head,apply:true,persist:async()=>{writes++;return true;}});
  assert.equal(resumed.status,'migrated');
  assert.equal(uploads,1);
  assert.equal(writes,2);
});

test('compare-and-swap conflict returns false without claiming success',async()=>{
  const db={from(){return {update(){return this;},eq(){return this;},select(){return Promise.resolve({data:[],error:null});}};}};
  const ok=await persistCloudinaryReference({kind:'category',row:{id:row.id},sourceValue:'old',asset:{secureUrl:cloudUrl('x'),publicId:'x'},db});
  assert.equal(ok,false);
});

test('rollback only restores when current reference matches this migration and keeps assets',async()=>{
  const original={...row,cloudinary_id:null};const id=mediaPublicId('product',row.product_id,hash,row.url);let updateCalled=0;
  const db={from(){return {update(){updateCalled++;return this;},eq(){return this;},select(fields){if(fields==='id')return Promise.resolve({data:[{id:row.id}],error:null});return this;},async maybeSingle(){return {data:{url:original.url,cloudinary_id:null},error:null};}};}};
  const current={...row,url:cloudUrl(id),cloudinary_id:id};
  const ok=await rollbackOne({kind:'product',originalRow:original,currentRow:current,sourceBytes:bytes,db});
  assert.equal(ok.restored,true);assert.equal(updateCalled,1);
  const conflict=await rollbackOne({kind:'product',originalRow:original,currentRow:{...current,url:'https://res.cloudinary.com/demo/image/upload/other.png'},sourceBytes:bytes,db});
  assert.equal(conflict.restored,false);assert.equal(updateCalled,1);
});

test('delivery validation rejects wrong resource type, format, URL, bytes, or hash',()=>{
  const id=mediaPublicId('ugc',row.id,hash),good=resource('ugc',id);
  assert.equal(validateCloudinaryResource(good,{kind:'ugc',publicId:id,sha256:hash,sourceBytes:bytes}).resourceType,'video');
  assert.throws(()=>validateCloudinaryResource({...good,resource_type:'image'},{kind:'ugc',publicId:id,sha256:hash,sourceBytes:bytes}),/fingerprint/);
  assert.throws(()=>validateCloudinaryResource({...good,bytes:99},{kind:'ugc',publicId:id,sha256:hash,sourceBytes:bytes}),/fingerprint/);
  assert.throws(()=>validateCloudinaryResource({...good,context:{custom:{source_sha256:'0'.repeat(64)}}},{kind:'ugc',publicId:id,sha256:hash,sourceBytes:bytes}),/fingerprint/);
  assert.throws(()=>validateCloudinaryResource({...good,secure_url:'http://evil.invalid/file.mp4'},{kind:'ugc',publicId:id,sha256:hash,sourceBytes:bytes}),/delivery URL/);
});

test('apply requires explicit project confirmation and supports one-record pilot selection',()=>{
  assert.equal(parseMediaMigrationArgs([]).apply,false);
  assert.throws(()=>parseMediaMigrationArgs(['--apply']),/exact production project/);
  assert.deepEqual(parseMediaMigrationArgs(['--apply','--confirm-project-ref','ibwigplqdqydtoiasplt','--only','ugc:11111111-1111-4111-8111-111111111111']).only,'ugc:11111111-1111-4111-8111-111111111111');
});

test('--only reads exactly one selected row and does not enumerate other production tables',async()=>{
  const calls=[];
  const selected={id:row.id,product_id:row.product_id,url:row.url,cloudinary_id:null};
  const db={from(table){calls.push(['from',table]);return {select(fields){calls.push(['select',fields]);return this;},eq(field,value){calls.push(['eq',field,value]);return this;},async maybeSingle(){calls.push(['maybeSingle']);return {data:selected,error:null};}};}};
  const args=parseMediaMigrationArgs(['--only',`product:${row.id}`]);
  const rows=await loadMigrationRows(db,args);
  assert.deepEqual(rows,[{...selected,__kind:'product'}]);
  assert.deepEqual(calls,[['from','product_images'],['select','id,product_id,url,cloudinary_id'],['eq','id',row.id],['maybeSingle']]);
});
