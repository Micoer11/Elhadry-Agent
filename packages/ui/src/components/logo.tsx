import { type ComponentProps } from "solid-js"

export const Mark = (props: { class?: string }) => {
  return (
    <svg
      data-component="logo-mark"
      classList={{ [props.class ?? ""]: !!props.class }}
      viewBox="0 0 100 100"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        data-slot="logo-mark-star"
        fill-rule="evenodd"
        clip-rule="evenodd"
        d="M50 3C53.5 27.5 72.5 46.5 97 50C72.5 53.5 53.5 72.5 50 97C46.5 72.5 27.5 53.5 3 50C27.5 46.5 46.5 27.5 50 3ZM50 38L62 50L50 62L38 50L50 38Z"
        fill="var(--icon-strong-base, #ffffff)"
      />
    </svg>
  )
}

// Elhadry Free provider mark: geometric E with the app star tucked at its top-right.
export const FreeMark = (props: { class?: string }) => {
  return (
    <svg
      data-component="logo-free-mark"
      classList={{ [props.class ?? ""]: !!props.class }}
      viewBox="0 0 100 100"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        data-slot="logo-free-mark-e"
        d="M18 28H44V34H24V55H42V61H24V82H44V88H18V28Z"
        fill="var(--icon-strong-base, #ffffff)"
      />
      <path
        data-slot="logo-free-mark-star"
        d="M66 10C67.3 20.7 73.3 26.7 84 28C73.3 29.3 67.3 35.3 66 46C64.7 35.3 58.7 29.3 48 28C58.7 26.7 64.7 20.7 66 10Z"
        fill="var(--icon-strong-base, #ffffff)"
      />
    </svg>
  )
}

// Compact Elhadry Agent mark, same geometry as Mark above.
export const Splash = (props: Pick<ComponentProps<"svg">, "ref" | "class">) => {
  return (
    <svg
      ref={props.ref}
      data-component="logo-splash"
      classList={{ [props.class ?? ""]: !!props.class }}
      viewBox="0 0 100 100"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        data-slot="logo-splash-pinwheel"
        fill-rule="evenodd"
        clip-rule="evenodd"
        d="M50 3C53.5 27.5 72.5 46.5 97 50C72.5 53.5 53.5 72.5 50 97C46.5 72.5 27.5 53.5 3 50C27.5 46.5 46.5 27.5 50 3ZM50 38L62 50L50 62L38 50L50 38Z"
        fill="var(--icon-strong-base)"
      />
    </svg>
  )
}

export const Logo = (props: { class?: string }) => {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 312 42"
      fill="none"
      classList={{ [props.class ?? ""]: !!props.class }}
    >
      <text
        x="0"
        y="31"
        textLength="312"
        lengthAdjust="spacingAndGlyphs"
        direction="ltr"
        unicode-bidi="isolate"
        font-family="Tahoma, system-ui, sans-serif"
        font-size="32"
        font-weight="600"
        letter-spacing="0"
        fill="currentColor"
      >
        Elhadry Agent
      </text>
    </svg>
  )
}
