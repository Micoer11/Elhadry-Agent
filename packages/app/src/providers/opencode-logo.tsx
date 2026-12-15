// Compact Elhadry Agent mark, same geometry as Mark in packages/ui/src/components/logo.tsx.
export function OpenCodeLogo(props: { class?: string }) {
  return (
    <svg
      data-component="opencode-logo"
      aria-hidden="true"
      class={props.class}
      viewBox="0 0 100 100"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        fill-rule="evenodd"
        clip-rule="evenodd"
        d="M50 3C53.5 27.5 72.5 46.5 97 50C72.5 53.5 53.5 72.5 50 97C46.5 72.5 27.5 53.5 3 50C27.5 46.5 46.5 27.5 50 3ZM50 38L62 50L50 62L38 50L50 38Z"
        fill="currentColor"
      />
    </svg>
  )
}
