import { benchmark, expect } from "../benchmark"
import { expectSessionTitle } from "../../utils/waits"
import {
  collectCachedRepaintTrace,
  compressCachedRepaintTrace,
  installCachedRepaintProbe,
  waitForCachedRepaintWindow,
} from "./session-tab-repaint-probe"
import { waitForStableTimeline } from "./session-tab-switch-probe"
import {
  fixture,
  installStressSessionTabs,
  installTimelineSettings,
  mockStressTimeline,
} from "../../utils/session-fixture"
import { sessionHref } from "../../utils/app"
import { sidebarSessionRow } from "../../utils/workspace"

benchmark("samples cached session repaint after the click", async ({ page, report }) => {
  benchmark.setTimeout(120_000)
  await mockStressTimeline(page)
  await installStressSessionTabs(page)
  await installTimelineSettings(page)
  await page.goto(sessionHref(fixture.targetID))
  await expectSessionTitle(page, fixture.expected.targetTitle)
  await waitForStableTimeline(page, fixture.expected.targetMessageIDs.at(-1)!)
  await sidebarSessionRow(page, fixture.expected.sourceTitle).click()
  await expectSessionTitle(page, fixture.expected.sourceTitle)
  await waitForStableTimeline(page, fixture.expected.sourceMessageIDs.at(-1)!)

  await installCachedRepaintProbe(page, {
    targetHref: sessionHref(fixture.targetID),
    destination: fixture.messages[fixture.targetID].map((message) => message.id),
    source: fixture.messages[fixture.sourceID].map((message) => message.id),
    last: fixture.expected.targetMessageIDs.at(-1)!,
    windowMs: 1_000,
  })

  await sidebarSessionRow(page, fixture.expected.targetTitle).click()
  await Promise.all([expectSessionTitle(page, fixture.expected.targetTitle), waitForCachedRepaintWindow(page, 1_000)])
  const result = await collectCachedRepaintTrace(page)
  report(compressCachedRepaintTrace(result))
  expect(result.samples.length).toBeGreaterThan(0)
})
