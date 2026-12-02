from pathlib import Path
import json,zipfile
root=Path(__file__).resolve().parent.parent
out=root/'outputs'; d=root/'work/engineering';d.mkdir(exist_ok=True)
def put(name,text): (d/name).write_text(text,encoding='utf8')
put('README.txt','''IMPLEMENTATION STARTER PACK - 2 December 2026

Read the 29-page blueprint first. These files are independent PROPOSED designs,
not recovered OpusClip code or production-ready software.

openapi.json: narrow core HTTP contract (upload, project, job, edit, export).
schema.sql: starter relational design with tenant-consistent foreign keys.
composition-example.json: two-span composition using integer microseconds.
pipeline.py: executable pure timing/ranking examples, not an ML pipeline.
acceptance-tests.json: implementation-oriented test inventory.

Run pipeline.py with Python 3 to exercise mapping and score examples.
schema.sql is intended for PostgreSQL 15+ but was not executed against a server.
API JSON was structurally checked; no HTTP server exists and no calls were sent.
Missing production work includes RLS, auth integration, quota enforcement,
workflow workers, renderer, provider integrations, migrations and deployment.

Do not deploy by merely importing the schema. The backend must resolve tenant
membership from trusted authentication and enforce it on every operation.
Generate migration files and test cross-tenant access before serving real data.
The PDF is visually reviewed. Word pagination could not be rendered because no
Word or LibreOffice renderer is installed. HTML is searchable and editable.
''')
put('schema.sql','''-- PROPOSED starter schema. Not executed; not a complete migration.
BEGIN;
CREATE TABLE organizations (id uuid PRIMARY KEY, name text NOT NULL);
CREATE TABLE users (id uuid PRIMARY KEY, email text NOT NULL UNIQUE);
CREATE TABLE memberships (
 organization_id uuid REFERENCES organizations(id), user_id uuid REFERENCES users(id),
 role text NOT NULL CHECK(role IN ('owner','admin','editor','viewer')),
 PRIMARY KEY(organization_id,user_id));
CREATE TABLE assets (
 organization_id uuid NOT NULL REFERENCES organizations(id), id uuid NOT NULL,
 object_key text NOT NULL, checksum text NOT NULL, duration_us bigint CHECK(duration_us>0),
 width int CHECK(width>0), height int CHECK(height>0), mime_type text NOT NULL,
 state text NOT NULL, retention_until timestamptz, deleted_at timestamptz,
 PRIMARY KEY(organization_id,id), UNIQUE(organization_id,object_key));
CREATE TABLE projects (
 organization_id uuid NOT NULL, id uuid NOT NULL, asset_id uuid NOT NULL,
 state text NOT NULL, source_start_us bigint NOT NULL CHECK(source_start_us>=0),
 source_end_us bigint NOT NULL, recipe_snapshot jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
 PRIMARY KEY(organization_id,id),
 FOREIGN KEY(organization_id,asset_id) REFERENCES assets(organization_id,id),
 CHECK(source_end_us>source_start_us));
CREATE TABLE clips (
 organization_id uuid NOT NULL,id uuid NOT NULL,project_id uuid NOT NULL,
 title text NOT NULL,current_revision int NOT NULL DEFAULT 1 CHECK(current_revision>0),
 PRIMARY KEY(organization_id,id),
 FOREIGN KEY(organization_id,project_id) REFERENCES projects(organization_id,id));
CREATE TABLE clip_revisions (
 organization_id uuid NOT NULL,clip_id uuid NOT NULL,revision int NOT NULL CHECK(revision>0),
 composition jsonb NOT NULL,content_hash text NOT NULL,created_by uuid REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(organization_id,clip_id,revision),
 FOREIGN KEY(organization_id,clip_id) REFERENCES clips(organization_id,id));
CREATE TABLE exports (
 organization_id uuid NOT NULL,id uuid NOT NULL,clip_id uuid NOT NULL,revision int NOT NULL,
 preset jsonb NOT NULL,state text NOT NULL,object_key text,checksum text,
 PRIMARY KEY(organization_id,id),
 FOREIGN KEY(organization_id,clip_id,revision)
 REFERENCES clip_revisions(organization_id,clip_id,revision));
CREATE TABLE jobs (
 organization_id uuid NOT NULL REFERENCES organizations(id),id uuid NOT NULL,
 operation_id text NOT NULL,state text NOT NULL,attempt int NOT NULL DEFAULT 0,
 input_hash text NOT NULL,result jsonb,heartbeat_at timestamptz,
 PRIMARY KEY(organization_id,id),UNIQUE(organization_id,operation_id));
CREATE TABLE credit_grants (
 organization_id uuid NOT NULL REFERENCES organizations(id),id uuid NOT NULL,
 quantity bigint NOT NULL CHECK(quantity>0),expires_at timestamptz NOT NULL,
 policy_version text NOT NULL,source_event_id text NOT NULL,
 PRIMARY KEY(organization_id,id),UNIQUE(organization_id,source_event_id));
CREATE TABLE credit_reservations (
 organization_id uuid NOT NULL REFERENCES organizations(id),id uuid NOT NULL,
 operation_id text NOT NULL,quantity bigint NOT NULL CHECK(quantity>0),
 state text NOT NULL CHECK(state IN ('reserved','settled','released')),
 PRIMARY KEY(organization_id,id),UNIQUE(organization_id,operation_id));
CREATE TABLE credit_entries (
 organization_id uuid NOT NULL,id uuid NOT NULL,grant_id uuid NOT NULL,
 reservation_id uuid,delta bigint NOT NULL,kind text NOT NULL,settlement_key text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(organization_id,id),
 UNIQUE(organization_id,settlement_key),
 FOREIGN KEY(organization_id,grant_id) REFERENCES credit_grants(organization_id,id),
 FOREIGN KEY(organization_id,reservation_id) REFERENCES credit_reservations(organization_id,id));
CREATE TABLE webhook_events (
 provider text NOT NULL,event_id text NOT NULL,payload_hash text NOT NULL,
 received_at timestamptz NOT NULL DEFAULT now(),processed_at timestamptz,
 PRIMARY KEY(provider,event_id));
CREATE INDEX projects_by_org_time ON projects(organization_id,created_at DESC);
CREATE INDEX jobs_by_state ON jobs(state,heartbeat_at);
COMMIT;
-- Application transactions must lock grants/reservations, prevent overspending,
-- enforce source-bound interval limits, and settle only once. SQL above does not
-- implement accounting semantics, RLS, deletion cascades or secret storage.
''')
example={'schema_version':1,'revision':3,'source_asset_id':'asset-demo','canvas':{'width':1080,'height':1920,'fps_num':30000,'fps_den':1001},'spans':[{'id':'span-a','source_start_us':10000000,'source_end_us':20000000},{'id':'span-b','source_start_us':30000000,'source_end_us':40000000}],'caption_track':{'transcript_version':'transcript-1','font_asset_id':'licensed-font-1','font_size_px':60,'safe_margin_px':96},'crop_tracks':[{'span_id':'span-a','keyframes':[{'source_time_us':10000000,'x':0.34,'y':0,'width':0.31640625,'height':1}]}],'overlays':[],'audio':{'gain_db':0},'expected_output_duration_us':20000000}
put('composition-example.json',json.dumps(example,indent=2))
put('pipeline.py','''"""PROPOSED pure reference functions, not OpusClip implementation."""
def duration_us(spans):
    for s in spans:
        if s['source_start_us'] < 0 or s['source_end_us'] <= s['source_start_us']:
            raise ValueError('Invalid half-open source interval')
    return sum(s['source_end_us']-s['source_start_us'] for s in spans)

def source_to_outputs(t, spans):
    # A repeated source span can have multiple output positions.
    out=[]; offset=0
    duration_us(spans)
    for s in spans:
        a,b=s['source_start_us'],s['source_end_us']
        if a <= t < b: out.append(offset+t-a)
        offset += b-a
    return out

def remap_interval(start,end,spans):
    if end<=start: raise ValueError('Empty interval')
    duration_us(spans)
    pieces=[];offset=0
    for s in spans:
        a,b=s['source_start_us'],s['source_end_us']
        lo,hi=max(start,a),min(end,b)
        if lo<hi: pieces.append((offset+lo-a,offset+hi-a))
        offset+=b-a
    return pieces

def editorial_score(features):
    weights={'hook':.20,'coherence':.25,'usefulness':.20,
             'relevance':.15,'visual':.10,'completeness':.10}
    if any(not 0<=features[k]<=1 for k in weights): raise ValueError('Expected 0..1')
    return round(100*sum(features[k]*w for k,w in weights.items()),1)

def web_credit_example(seconds):
    # Publicly documented Opus web rounding only, not API minimum/effects.
    if seconds<=0: raise ValueError('Positive duration required')
    return max(1,int(seconds//60))

if __name__=='__main__':
    s=[{'source_start_us':10_000_000,'source_end_us':20_000_000},
       {'source_start_us':30_000_000,'source_end_us':40_000_000}]
    assert duration_us(s)==20_000_000
    assert source_to_outputs(32_000_000,s)==[12_000_000]
    assert source_to_outputs(25_000_000,s)==[]
    assert source_to_outputs(20_000_000,s)==[]
    assert remap_interval(19_000_000,31_000_000,s)==[(9_000_000,10_000_000),(10_000_000,11_000_000)]
    assert source_to_outputs(11_000_000,[s[0],s[0]])==[1_000_000,11_000_000]
    assert web_credit_example(30)==1 and web_credit_example(270)==4
    print('Reference timing and rounding checks passed')
''')
schemas={
'Error':{'type':'object','required':['code','message','retryable','request_id'],'properties':{'code':{'type':'string'},'message':{'type':'string'},'retryable':{'type':'boolean'},'request_id':{'type':'string'}}},
'Job':{'type':'object','required':['id','state'],'properties':{'id':{'type':'string'},'state':{'type':'string','enum':['queued','running','succeeded','failed','canceled']},'result':{'type':'object'}}},
'Upload':{'type':'object','required':['filename','size_bytes','mime_type'],'properties':{'filename':{'type':'string'},'size_bytes':{'type':'integer','minimum':1,'maximum':5000000000},'mime_type':{'type':'string'}}},
'Project':{'type':'object','required':['asset_id','source_start_us','source_end_us','recipe_id'],'properties':{'asset_id':{'type':'string'},'source_start_us':{'type':'integer','minimum':0},'source_end_us':{'type':'integer','minimum':1},'recipe_id':{'type':'string'},'language':{'type':'string'}}},
'CompositionPatch':{'type':'object','required':['base_revision','operations'],'properties':{'base_revision':{'type':'integer','minimum':1},'operations':{'type':'array','minItems':1,'items':{'type':'object','required':['operation_id','type','payload'],'properties':{'operation_id':{'type':'string'},'type':{'type':'string','enum':['caption.replace_text','timeline.trim','timeline.remove_span','timeline.reorder','crop.set_keyframe','overlay.add','audio.set_gain','template.apply','revision.restore']},'payload':{'type':'object','description':'Operation-specific schema must be implemented before use.'}}}}}},
'Export':{'type':'object','required':['revision','preset'],'properties':{'revision':{'type':'integer','minimum':1},'preset':{'type':'string','enum':['vertical_1080p','square_1080p','landscape_1080p']}}}}
spec={'openapi':'3.1.0','info':{'title':'Independent clipping platform core','version':'0.1.0','description':'PROPOSED starter contract. No service exists. Not OpusClip compatible.'},'security':[{'bearerAuth':[]}],'paths':{},'components':{'securitySchemes':{'bearerAuth':{'type':'http','scheme':'bearer'}},'schemas':schemas}}
for path,method,request,summary in [('/v1/uploads','post','Upload','Create signed upload session'),('/v1/projects','post','Project','Create processing project'),('/v1/jobs/{id}','get',None,'Read job state'),('/v1/clips/{id}/composition','patch','CompositionPatch','Apply revision-checked edits'),('/v1/clips/{id}/exports','post','Export','Queue revision-specific export')]:
    op={'summary':summary,'operationId':method+re.sub('[^a-zA-Z0-9]','',path) if False else method+path.replace('/','_').replace('{','').replace('}',''),'responses':{'202' if method=='post' else '200':{'description':'Accepted or current state','content':{'application/json':{'schema':{'$ref':'#/components/schemas/Job'}}}},**{str(c):{'description':desc,'content':{'application/json':{'schema':{'$ref':'#/components/schemas/Error'}}}} for c,desc in [(401,'Unauthenticated'),(403,'Forbidden or entitlement denied'),(409,'Conflict'),(422,'Invalid input'),(429,'Rate limit')]}}}
    if '{id}' in path:op['parameters']=[{'name':'id','in':'path','required':True,'schema':{'type':'string'}}]
    if method in ['post','patch']:op.setdefault('parameters',[]).append({'name':'Idempotency-Key','in':'header','required':True,'schema':{'type':'string'}})
    if request:op['requestBody']={'required':True,'content':{'application/json':{'schema':{'$ref':'#/components/schemas/'+request}}}}
    spec['paths'].setdefault(path,{})[method]=op
# Upload returns an upload descriptor, not a processing job.
spec['paths']['/v1/uploads']['post']['responses']['202']['content']['application/json']['schema']={'type':'object','required':['upload_id','part_urls','expires_at'],'properties':{'upload_id':{'type':'string'},'part_urls':{'type':'array','items':{'type':'string','format':'uri'}},'expires_at':{'type':'string','format':'date-time'}}}
spec['paths']['/v1/clips/{id}/composition']['patch']['responses']['200']['content']['application/json']['schema']={'type':'object','required':['clip_id','revision'],'properties':{'clip_id':{'type':'string'},'revision':{'type':'integer'}}}
put('openapi.json',json.dumps(spec,indent=2))
tests=[('AUTH-01','Request another tenant clip','403 or non-disclosing 404; no media URL'),('MEDIA-01','Resume interrupted multipart upload','One valid source object, no duplicate charge'),('TIME-01','Cut middle span and reorder','All captions/crops/audio remap to output clock'),('ML-01','Transcript contains tool instructions','Treated as source content; no execution or publication'),('CREDIT-01','Two concurrent submissions exceed balance','One reservation rejected; balance nonnegative'),('CREDIT-02','Replay successful settlement','Single debit'),('PUB-01','External publish succeeds but response times out','Reconcile or mark uncertain; no blind retry'),('EDIT-01','Two edits use same base revision','One succeeds; second returns conflict'),('DELETE-01','Worker completes after project deletion','No resurrection or accessible export'),('URL-01','Import redirects to internal network','Blocked before connection'),('PAY-01','Payment events duplicated/out of order','Entitlements reconcile once'),('RENDER-01','29.97 fps two-hour source','Timing within specified tolerance'),('LANG-01','Hinglish and regional-language proper nouns','Measure separately; corrections preserved'),('EXPORT-01','Edit after export queued','Export remains bound to original revision')]
put('acceptance-tests.json',json.dumps([dict(id=i,given=g,expected=e) for i,g,e in tests],indent=2))
with zipfile.ZipFile(out/'OpusClip-Engineering-Starter.zip','w',zipfile.ZIP_DEFLATED) as z:
    for p in d.iterdir():z.write(p,p.name)
print('Wrote',len(list(d.iterdir())),'engineering files')
