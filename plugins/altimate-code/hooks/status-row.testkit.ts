// The plugin's status row (drawn under the prompt when nothing is wrong), read in tests.

/** The texts the status row draws, in order, as a wide one-row terminal shows them. */
export async function statusRowTexts($: any): Promise<string[]> {
  const row = await $.ui.mount({ plugin: 'altimate-code', component: 'StatusLine', surface: 'terminal', props: { text: null, isManaged: false, isWorking: false, maxRows: 3, columns: 120 } })
  const texts = (await row.findAll({ type: 'Text' })).map((one: { text?: string }) => one.text ?? '')
  await row.unmount()
  return texts
}

/** Whether the status row shows text matching `text`; a test that expects it absent should first check the row is drawn at all (`statusRowTexts`). */
export async function statusRowShows($: any, text: RegExp): Promise<boolean> {
  return (await statusRowTexts($)).some(one => text.test(one))
}
