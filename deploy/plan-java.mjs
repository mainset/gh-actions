// A Java app (or Kotlin's) without a Dockerfile: Maven or Gradle builds one jar that starts
// by itself, as Spring Boot's, Quarkus' and Micronaut's do.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { planApp, readText } from './plan-files.mjs';
import { planPages } from './plan-node.mjs';
import { startCommandOf } from './procfile.mjs';

// The versions that last, and the default: the newest of them.
const VERSIONS = [8, 11, 17, 21, 25];
const DEFAULT_VERSION = 25;
const GRADLE_IMAGE = 'gradle:9';

const GRADLE_FILES = ['build.gradle', 'build.gradle.kts'];

const hasGradle = (context) =>
  GRADLE_FILES.some((name) => existsSync(join(context, name)));
const isJavaApp = (context) =>
  existsSync(join(context, 'pom.xml')) || hasGradle(context);

// ========== Its version ==========

// Where each kind of file says it: `1.8` is 8.
const SAYS_VERSION = [
  [
    'system.properties',
    /^\s*java\.runtime\.version\s*=\s*(?<version>[\d.]+)/mv,
  ],
  ['.java-version', /^\s*(?:\w+-)?(?<version>\d[\d.]*)/v],
  [
    'pom.xml',
    /<(?<tag>java\.version|maven\.compiler\.release|maven\.compiler\.target|maven\.compiler\.source|release)>\s*(?<version>[\d.]+)/v,
  ],
  ...GRADLE_FILES.map((name) => [
    name,
    /(?:JavaLanguageVersion\.of\(\s*|jvmToolchain\(\s*|(?:source|target)Compatibility\s*=\s*(?:JavaVersion\.VERSION_)?["']?|JVM_)(?<version>\d[\d._]*)/v,
  ]),
];

// One that lasts and runs what the app was written for. NOTE: Gradle's toolchain asks for
// just the one it names, and an app that names one which has ended gets that.
function javaVersionOf(context) {
  const [text] = SAYS_VERSION.map(
    ([name, pattern]) =>
      pattern.exec(readText(join(context, name)) ?? '')?.groups.version,
  ).filter(Boolean);
  if (!text) {
    return DEFAULT_VERSION;
  }

  const [first, second] = text.split(/[._]/v).map(Number);
  const asked = first === 1 ? second : first;
  return hasGradle(context)
    ? asked
    : (VERSIONS.find((version) => version >= asked) ?? asked);
}

// ========== Its jar ==========

// The one that starts by itself, among what the build leaves: not the app without its
// packages (`-plain`, `original-`), its sources or its texts.
// NOTE: in the image, as only the build knows its name.
const TAKE_JAR = `set -- $(ls target/*.jar build/libs/*.jar 2>/dev/null | grep -vE '(-plain|-sources|-javadoc|-tests)\\.jar$|/original-[^/]*$'); if [ -d target/quarkus-app ]; then mv target/quarkus-app /out; elif [ -d build/quarkus-app ]; then mv build/quarkus-app /out; elif [ $# -eq 1 ]; then mkdir /out && mv "$1" /out/app.jar; else echo "The build made $# jars that could be the app, and it has to be one: $*. Add a Dockerfile that takes the right one" >&2; exit 1; fi`;

function builderOf(context, version) {
  if (existsSync(join(context, 'pom.xml'))) {
    return {
      from: `maven:3-eclipse-temurin-${version}`,
      build: 'mvn --batch-mode --no-transfer-progress -DskipTests package',
    };
  }

  return existsSync(join(context, 'gradlew'))
    ? {
        from: `eclipse-temurin:${version}-jdk`,
        build: 'sh ./gradlew --no-daemon --console=plain assemble',
      }
    : {
        from: `${GRADLE_IMAGE}-jdk${version}`,
        build: 'gradle --no-daemon --console=plain assemble',
      };
}

// NOTE: Quarkus writes a .dockerignore for its own Dockerfiles, which take what was built
// before: it leaves out everything else, the sources too.
function dockerignoreOf(context) {
  const text = readText(join(context, '.dockerignore')) ?? '';
  return /^\*\s*$/mv.test(text) && !/^!\/?(?:\*|src)/mv.test(text) ? '' : text;
}

// ========== The plan ==========

// Each framework has its own name for the port. NOTE: a quarter of the memory is left to
// what isn't the heap: Java takes a quarter of it for the heap by itself.
const START = [
  // eslint-disable-next-line no-template-curly-in-string -- the shell's
  'export SERVER_PORT="${SERVER_PORT:-$PORT}" QUARKUS_HTTP_PORT="${QUARKUS_HTTP_PORT:-$PORT}" MICRONAUT_SERVER_PORT="${MICRONAUT_SERVER_PORT:-$PORT}"',
  'exec java -XX:MaxRAMPercentage=75 -jar $(ls /opt/app/*.jar)',
].join('; ');

function planJavaApp({ context, buildArgs }, dir) {
  const version = javaVersionOf(context);
  const { from, build } = builderOf(context, version);
  const { command, warnings } = startCommandOf(context, {
    usual: START,
    example: 'java -jar /opt/app/app.jar',
  });
  const pages = planPages(context);
  return planApp({ context, buildArgs }, dir, {
    from,
    dockerignore: dockerignoreOf(context),
    setup: pages.setup,
    steps: [...pages.steps, build, TAKE_JAR],
    run: [
      `FROM eclipse-temurin:${version}-jre`,
      // A visitor came by https, and only the proxy that says so reaches it: Spring's and
      // Quarkus' own names for believing it.
      'ENV HOME=/tmp SERVER_FORWARDHEADERSSTRATEGY=native QUARKUS_HTTP_PROXY_PROXY_ADDRESS_FORWARDING=true',
      'WORKDIR /opt/app',
      'COPY --from=build --chown=nobody:nogroup /out ./',
      'USER nobody',
      `CMD ${JSON.stringify(['bash', '-c', command])}`,
    ],
    warnings: [...warnings, ...pages.warnings],
  });
}

export { isJavaApp, planJavaApp };
