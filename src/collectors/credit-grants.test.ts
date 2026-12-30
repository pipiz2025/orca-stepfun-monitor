import { assert, test } from 'orca/testing'
import { decodeCreditGrantsPayload } from './credit-grants'

const liveGrant = {
  status: 1,
  desc: 'ok',
  server_time: '1798644846',
  total: { credit_total: '200000000', credit_used: '1234567', credit_residual: '198765433' },
  grants: [{
    series_code: 'test-new-year',
    name: '元旦惊喜',
    status: 2,
    credit_total: '200000000',
    credit_used: '1234567',
    credit_residual: '198765433',
    expire_at: '1893456000',
    usable_now: true,
    next_usable_at: '0',
    usage_rule_desc: '工作日 00:00-23:59、周末 00:00-23:59 可用'
  }]
}

test('赠送额度解析：保留真实新年赠额金额、余额、到期时间和可用规则', () => {
  const { pools, warnings } = decodeCreditGrantsPayload(liveGrant)
  assert.deepEqual(warnings, [])
  assert.equal(pools.length, 1)
  assert.equal(pools[0].kind, 'gift')
  assert.equal(pools[0].label, '元旦惊喜')
  assert.equal(pools[0].limit, '200000000')
  assert.equal(pools[0].used, '1234567')
  assert.equal(pools[0].remaining, '198765433')
  assert.equal(pools[0].used_percent, 0.6)
  assert.equal(pools[0].remaining_percent, 99.38)
  assert.equal(pools[0].expires_at_ms, 1893456000000)
  assert.equal(pools[0].description, liveGrant.grants[0].usage_rule_desc)
})

test('赠送额度解析：空列表与无效整体响应', () => {
  assert.deepEqual(decodeCreditGrantsPayload({ grants: [] }).pools, [])
  for (const raw of [null, [], {}, { grants: 'bad' }]) {
    let threw = false
    try {
      decodeCreditGrantsPayload(raw)
    } catch {
      threw = true
    }
    assert.equal(threw, true)
  }
})

test('赠送额度解析：跳过畸形条目和重复额度，合法条目不受影响', () => {
  const { pools, warnings } = decodeCreditGrantsPayload({
    grants: [
      liveGrant.grants[0],
      { ...liveGrant.grants[0] },
      null,
      { name: '缺少系列码' },
      { ...liveGrant.grants[0], series_code: 'bad', credit_total: '-1' },
      { ...liveGrant.grants[0], series_code: 'invalid-time', expire_at: 'yesterday' }
    ]
  })
  assert.equal(pools.length, 2)
  assert.equal(pools[0].remaining, '198765433')
  assert.equal(pools[1].expires_at_ms, null)
  assert.equal(warnings.length, 3)
})
