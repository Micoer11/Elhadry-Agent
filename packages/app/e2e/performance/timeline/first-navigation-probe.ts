import type { Page } from "@playwright/test"
import { summarizeFirstNavigation, type FirstNavigationSample } from "./first-navigation-metrics"

type FirstNavigationProbe = {
  samples: FirstNavigationSample[]
  stop: () => void
}

declare global {
  interface Window {
    __firstNavigationProbe?: FirstNavigationProbe
  }
}

export async function measureFirstNavigation(
  page: Page,
  input: {
    href: string
    destinationPath: string
    sourceSelector: string
    destinationSelector: string
    contentSelector: string
    trigger?: string
    navigate: () => Promise<void>
  },
) {
  await page.evaluate(
    ({ href, destinationPath, sourceSelector, destinationSelector, contentSelector, trigger }) => {
      const samples: FirstNavigationSample[] = []
      let started: number | undefined
      let running = true

      const destinationMatches = (value: string) =>
        destinationPath.endsWith("*") ? value.startsWith(destinationPath.slice(0, -1)) : value === destinationPath

      const visible = (selector: string) =>
        [...document.querySelectorAll<HTMLElement>(selector)].some((element) => {
          const rect = element.getBoundingClientRect()
          const style = getComputedStyle(element)

          return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none"
        })

      const sample = () => {
        if (!running || started === undefined) return
        requestAnimationFrame(() => {
          setTimeout(() => {
            if (!running || started === undefined) return
            samples.push({
              observedAtMs: performance.now() - started,
              source: visible(sourceSelector),
              destination:
                destinationMatches(`${location.pathname}${location.search}`) && visible(destinationSelector),
              content: visible(contentSelector),
              pathname: `${location.pathname}${location.search}`,
              center: document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.textContent?.slice(0, 80),
            })
            sample()
          }, 0)
        })
      }

      document.addEventListener(
        "click",
        (event) => {
          const target = event.target instanceof Element ? event.target : undefined

          if (trigger ? !target?.closest(trigger) : target?.closest("a")?.getAttribute("href") !== href) return
          started = performance.now()
          sample()
        },
        { capture: true, once: true },
      )
      window.__firstNavigationProbe = {
        samples,
        stop: () => {
          running = false
        },
      }
    },
    {
      href: input.href,
      destinationPath: input.destinationPath,
      sourceSelector: input.sourceSelector,
      destinationSelector: input.destinationSelector,
      contentSelector: input.contentSelector,
      trigger: input.trigger,
    },
  )
  await input.navigate()
  await page.waitForFunction(() => {
    const samples = window.__firstNavigationProbe?.samples

    if (!samples) return false

    return samples.length >= 3 && samples.slice(-3).every((sample) => sample.destination && !sample.source)
  })

  const samples = await page.evaluate(() => {
    const probe = window.__firstNavigationProbe!
    probe.stop()

    return probe.samples
  })

  return { summary: summarizeFirstNavigation(samples), samples }
}
