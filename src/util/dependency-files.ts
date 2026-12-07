// Copied from ticket-factory (MIT). See NOTICE.md.
/**
 * Files that define which third-party code a repo runs. An agent must not
 * change them on its own: a changed dependency is a supply-chain decision for
 * a person, whatever the ecosystem. Matched with the glob rules in util/glob.
 */
export const DEFAULT_DEPENDENCY_PATHS: string[] = [
  // JavaScript and TypeScript
  '**/package.json',
  '**/package-lock.json',
  '**/npm-shrinkwrap.json',
  '**/pnpm-lock.yaml',
  '**/pnpm-workspace.yaml',
  '**/yarn.lock',
  '**/.yarnrc*',
  '**/.npmrc',
  '**/bun.lock',
  '**/bun.lockb',
  // Python
  '**/requirements*.txt',
  '**/constraints*.txt',
  '**/requirements/**',
  '**/constraints/**',
  '**/Pipfile',
  '**/Pipfile.lock',
  '**/pyproject.toml',
  '**/poetry.lock',
  '**/uv.lock',
  '**/setup.py',
  '**/setup.cfg',
  // Go
  '**/go.mod',
  '**/go.sum',
  '**/go.work',
  // Rust
  '**/Cargo.toml',
  '**/Cargo.lock',
  // Ruby
  '**/Gemfile',
  '**/Gemfile.lock',
  // PHP
  '**/composer.json',
  '**/composer.lock',
  // JVM
  '**/pom.xml',
  '**/build.gradle',
  '**/build.gradle.kts',
  '**/settings.gradle*',
  '**/gradle.lockfile',
  // .NET
  '**/*.csproj',
  '**/*.fsproj',
  '**/*.vbproj',
  '**/packages.lock.json',
  '**/Directory.Packages.props',
  // Elixir, Swift, Dart
  '**/mix.exs',
  '**/mix.lock',
  '**/Package.swift',
  '**/Package.resolved',
  '**/pubspec.yaml',
  '**/pubspec.lock',
];
