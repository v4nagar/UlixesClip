"""PROPOSED pure reference functions, not OpusClip implementation."""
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
