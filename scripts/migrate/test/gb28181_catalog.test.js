/**
 * GB28181 Catalog 解析与多包聚合单元测试。不连接网络与数据库。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { decodeXml, parseCatalog, CatalogCollector } = require('../../../services/gb28181/sip/catalog');

const SINGLE = `<?xml version="1.0" encoding="GB2312"?>
<Response>
  <CmdType>Catalog</CmdType>
  <SN>7</SN>
  <DeviceID>34020000001320000001</DeviceID>
  <SumNum>1</SumNum>
  <DeviceList Num="1">
    <Item>
      <DeviceID>34020000001320000001</DeviceID>
      <Name>前门摄像机</Name>
      <Manufacturer>Hikvision</Manufacturer>
      <Model>DS-2CD</Model>
      <Parental>0</Parental>
      <ParentID>34020000002000000001</ParentID>
      <RegisterWay>1</RegisterWay>
      <Secrecy>0</Secrecy>
      <Status>ON</Status>
      <PTZType>1</PTZType>
      <IPAddress>192.168.1.39</IPAddress>
      <Port>5060</Port>
      <BusinessGroup>default</BusinessGroup>
    </Item>
  </DeviceList>
</Response>`;

test('解析单通道目录：字段完整、扩展字段保留', () => {
    const parsed = parseCatalog(SINGLE);
    assert.strictEqual(parsed.sn, 7);
    assert.strictEqual(parsed.sum, 1);
    assert.strictEqual(parsed.items.length, 1);
    const c = parsed.items[0];
    assert.strictEqual(c.channel_id, '34020000001320000001');
    assert.strictEqual(c.name, '前门摄像机');
    assert.strictEqual(c.manufacturer, 'Hikvision');
    assert.strictEqual(c.model, 'DS-2CD');
    assert.strictEqual(c.parent_id, '34020000002000000001');
    assert.strictEqual(c.register_way, 1);
    assert.strictEqual(c.status, 'ON');
    assert.strictEqual(c.is_online, 1);
    assert.strictEqual(c.ip_address, '192.168.1.39');
    assert.strictEqual(c.port, 5060);
    assert.deepStrictEqual(JSON.parse(c.extra_json), { BusinessGroup: 'default' });
});

test('解析多包目录并按 DeviceID 去重', () => {
    const page = (ids) => `<Response><CmdType>Catalog</CmdType><SN>8</SN><SumNum>3</SumNum>
        <DeviceList>${ids.map((id) => `<Item><DeviceID>${id}</DeviceID><Name>${id}</Name><Status>ON</Status></Item>`).join('')}</DeviceList></Response>`;
    const collector = new CatalogCollector({ timeoutMs: 1000, idleMs: 200 });
    collector.accept(parseCatalog(page(['a', 'b'])));
    assert.strictEqual(collector.channels.size, 2);
    collector.accept(parseCatalog(page(['b', 'c'])));
    assert.strictEqual(collector.channels.size, 3, '重复通道不得重复计数');
    collector.finish('complete');
    return collector.wait().then((result) => {
        assert.strictEqual(result.complete, true);
        assert.strictEqual(result.channels.length, 3);
    });
});

test('GB2312 声明按 GB18030 解码中文名称', () => {
    const prefix = Buffer.from('<?xml version="1.0" encoding="GB2312"?><Response><DeviceList><Item><DeviceID>a</DeviceID><Name>', 'latin1');
    const gb = Buffer.from([0xB2, 0xE2, 0xCA, 0xD4]); // 测试
    const suffix = Buffer.from('</Name><Status>ON</Status></Item></DeviceList></Response>', 'latin1');
    const parsed = parseCatalog(decodeXml(Buffer.concat([prefix, gb, suffix])));
    assert.strictEqual(parsed.items[0].name, '测试');
});

test('SumNum=0 且无通道时结束为空目录', () => {
    const collector = new CatalogCollector({ timeoutMs: 1000, idleMs: 200 });
    collector.accept(parseCatalog('<Response><SN>9</SN><SumNum>0</SumNum><DeviceList Num="0"></DeviceList></Response>'));
    return collector.wait().then((result) => {
        assert.strictEqual(result.reason, 'empty');
        assert.strictEqual(result.channels.length, 0);
    });
});

test('未达到 SumNum 时超时结束且标记未完成', () => {
    const collector = new CatalogCollector({ timeoutMs: 500, idleMs: 100 });
    collector.accept(parseCatalog('<Response><SN>10</SN><SumNum>3</SumNum><DeviceList><Item><DeviceID>a</DeviceID><Status>ON</Status></Item></DeviceList></Response>'));
    return collector.wait().then((result) => {
        assert.strictEqual(result.complete, false);
        assert.strictEqual(result.channels.length, 1);
        assert.ok(['idle', 'timeout'].includes(result.reason));
    });
});
