'use strict'
// Called from managed-effort-ui-smoke.cjs with a live, isolated chat. Both
// Magpie routes have the same native levels. Only Astra adds the two below.
const assert = require('node:assert/strict')
const labels = {ultra:'超高', persistent:'持续'}

module.exports = async function checkFuseEfforts(page,astra,other,native) {
  const button = name=>page.getByRole('button',{name,exact:true})
  await button('Fuse 设置').click()
  const editor = page.getByRole('dialog',{name:'配置 Fuse'})
  await editor.getByRole('navigation',{name:'Fuse 设置范围'}).getByRole('button',{name:'全局'}).click()
  const picker = page.getByRole('dialog',{name:'选择模型',exact:true})
  async function chooseModel(trigger,route) {
    await trigger.click()
    await picker.getByLabel('全局搜索模型').fill(route)
    await picker.getByRole('button').and(picker.getByTitle(route,{exact:true})).click()
    await picker.waitFor({state:'hidden'})
  }
  await chooseModel(button('选择低智模型'),other)

  for (const [role,level,upstream] of [['二级指挥官','ultra','max'],['三级 Worker','persistent','disabled']]) {
    const source = editor.getByLabel(role+'模型来源')
    const effort = editor.getByLabel(role+'思考强度')
    const row = editor.locator('.fs-role').filter({has:page.getByLabel(role+'思考强度')})
    const status = row.getByRole('status')
    const option = value=>effort.locator(`option[value="${value}"]`)
    async function checkChoices(managed) {
      await effort.locator('option[value="max"]:enabled').waitFor({state:'attached'})
      const enabled = await effort.locator('option:enabled').evaluateAll(list=>list.map(item=>item.value))
      const expected = ['auto','off',...native,'delegate']
      if (managed) expected.push(...Object.keys(labels))
      assert.deepEqual(enabled.sort(),expected.sort(),`${role} · ${managed ? astra : other}`)
    }

    await source.selectOption('')
    await chooseModel(row.locator('button[aria-haspopup="dialog"]'),astra)
    await checkChoices(true)
    for (const [value,label] of Object.entries(labels)) {
      assert.equal(await option(value).textContent(),`${label} · ${value}`)
    }
    await effort.selectOption('max')
    await source.selectOption('low')
    await row.getByText(other,{exact:true}).waitFor()
    await checkChoices(false)
    assert.equal(await effort.inputValue(),'max')
    for (const value of Object.keys(labels)) assert.equal(await option(value).count(),0)

    await source.selectOption('')
    assert.equal(await effort.inputValue(),'max')
    await effort.selectOption(level)
    await status.filter({hasText:new RegExp(`${level}.*Astra.*${upstream}`)}).waitFor()

    // A previously selected unsupported value survives only as a disabled row.
    await source.selectOption('low')
    await row.getByRole('alert').filter({hasText:'已保留原选择'}).waitFor()
    await checkChoices(false)
    assert.equal(await effort.inputValue(),level)
    assert.equal(await option(level).isDisabled(),true)
    assert.equal(await status.count(),0)

    await source.selectOption('')
    await row.getByText(astra,{exact:true}).waitFor()
    await checkChoices(true)
    assert.equal(await effort.inputValue(),level)
    assert.equal(await row.getByRole('alert').count(),0)
  }
  await button('关闭 Fuse 设置').click()
  await button('放弃修改').click()
  await editor.waitFor({state:'hidden'})
}
