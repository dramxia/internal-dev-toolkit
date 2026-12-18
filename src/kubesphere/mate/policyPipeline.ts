import { isSegment } from './catalog'
import { DEFAULT_CLUSTER, TEST_CLUSTER } from './defaults'
import { blockedStages, selectedWorkload, type StageInspection } from './templateTargets'
import type { Service, PublishTargets } from './types'

interface Destination {
  image: string
  namespace: string
  deployment: string
}

/**
 * 唯一受信的锁版脚本。只允许替换下方校验过的字面量，不能通过插入注释、同名阶段、
 * 提前构建、忽略退出码、改用标签部署等方式获得锁版标识。接入示例由离线测试对照。
 */
export function pinnedPipeline({ image, namespace, deployment }: Destination, sonar = 'true') {
  return `pipeline {
  agent { label 'idt-isolated' }
  options {
    skipDefaultCheckout(true)
    disableConcurrentBuilds()
  }
  environment {
    IDT_IMAGE = '${image}'
    IDT_NAMESPACE = '${namespace}'
    IDT_DEPLOYMENT = '${deployment}'
  }
  stages {
    stage('检出并核对提交') {
      steps {
        deleteDir()
        git branch: params.BRANCH, credentialsId: 'idt-git-read', url: params.GITURL
        sh '''
          set +x
          set -eu
          actual=$(git rev-parse --verify HEAD)
          test -n "$actual"
          if [ -n "$EXPECTED_COMMIT" ]; then
            test "$actual" = "$EXPECTED_COMMIT"
          fi
          echo "IDT-CHECKOUT $BRANCH $actual"
        '''
      }
    }
    stage('代码分析') {
      when { environment name: 'check-code', value: '${sonar}' }
      steps { sh 'sonar-scanner -Dsonar.qualitygate.wait=true' }
    }
    stage('编译上传镜像') {
      steps {
        script {
          env.IDT_PINNED_IMAGE = sh(returnStdout: true, script: '''
            set +x
            set -eu
            tag="SNAPSHOT-$BUILD_NUMBER"
            ref="$IDT_IMAGE:$tag"
            docker build -t "$ref" . >&2
            receipt=$(mktemp)
            trap 'rm -f "$receipt"' EXIT
            docker push "$ref" > "$receipt"
            cat "$receipt" >&2
            digest=$(awk -v tag="$tag:" '$1 == tag && $2 == "digest:" {print $3}' "$receipt")
            test "\${#digest}" -eq 71
            printf '%s\\\\n' "$digest" | grep -Eq '^sha256:[a-f0-9]{64}$'
            printf '%s@%s' "$IDT_IMAGE" "$digest"
          ''').trim()
        }
      }
    }
    stage('发布到测试环境') {
      when { environment name: 'INSTALLTEST', value: 'true' }
      steps {
        withCredentials([file(credentialsId: 'test-kubeconfig', variable: 'KUBECONFIG')]) {
          sh 'kubectl --context learnking-test --namespace "$IDT_NAMESPACE" set image deployment/"$IDT_DEPLOYMENT" app="$IDT_PINNED_IMAGE"'
        }
      }
    }
    stage('发布到预生产环境') {
      when { environment name: 'INSTALLPRE', value: 'true' }
      steps {
        withCredentials([file(credentialsId: 'pre-kubeconfig', variable: 'KUBECONFIG')]) {
          sh 'kubectl --context learnking-pre --namespace "$IDT_NAMESPACE" set image deployment/"$IDT_DEPLOYMENT" app="$IDT_PINNED_IMAGE"'
        }
      }
    }
  }
}`
}

export function pinnedRepository(file: string) {
  return /^    IDT_IMAGE = '([a-z0-9.-]+(?::[1-9]\d{0,4})?\/[a-z0-9._/-]+)'$/m.exec(file)?.[1]
}

export function pinnedStages(
  source: string,
  service: Service | undefined,
  flags: ReadonlyMap<string, string>,
  targets: PublishTargets,
  scans: ReadonlyMap<string, string>,
): StageInspection {
  const reject = blockedStages
  const file = source.replace(/\r\n/g, '\n').trim()
  const image = pinnedRepository(file)
  const namespace = /^    IDT_NAMESPACE = '([a-z0-9-]+)'$/m.exec(file)?.[1]
  const deployment = /^    IDT_DEPLOYMENT = '([a-z0-9.-]+)'$/m.exec(file)?.[1]
  const sonar = /environment name: 'check-code', value: '(true)'/i.exec(file)?.[1]
  if (
    !image ||
    !namespace ||
    !deployment ||
    !sonar ||
    !service ||
    !isSegment(namespace) ||
    !isSegment(deployment) ||
    namespace.length > 63 ||
    !image
      .split('/')
      .every((part, i) =>
        i === 0 ? isSegment(part.split(':')[0]) : /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/.test(part),
      ) ||
    Number(image.split('/')[0]!.split(':')[1]) > 65535 ||
    image.length > 255 ||
    image.split('/').at(-1) !== service.pipeline ||
    namespace !== (service.namespace || service.workload?.namespace) ||
    deployment !== (service.workload?.name || service.pipeline) ||
    (service.workload &&
      (service.workload.kind !== 'deployments' || service.workload.namespace !== namespace)) ||
    file !== pinnedPipeline({ image, namespace, deployment }, sonar)
  )
    return reject('EXPECTED_COMMIT 已声明，但无法核实构建前检出校验和镜像摘要部署，请检查模板或变量覆盖')
  if (
    !flags.has('INSTALLPRE') ||
    !flags.has('INSTALLTEST') ||
    (targets.pre && flags.get('INSTALLPRE') !== 'true') ||
    (targets.test && flags.get('INSTALLTEST') !== 'true')
  )
    return reject('锁版模板需要独立的预生产和测试发布开关，开启值必须为 true')
  if (scans.has('semgrep-check') || (scans.has('check-code') && scans.get('check-code') !== sonar))
    return reject('锁版模板与本次扫描配置不符，请核对扫描阶段')
  const target = selectedWorkload(service, targets.test ? TEST_CLUSTER : DEFAULT_CLUSTER)
  if ((targets.pre || targets.test) && !target)
    return reject('锁版模板缺少明确的服务关联，请核对发布目标')
  const deployStages: string[] = []
  const skippedStages: string[] = []
  const stage = (enabled: boolean, name: string) => (enabled ? deployStages : skippedStages).push(name)
  stage(targets.test, '发布到测试环境')
  stage(targets.pre, '发布到预生产环境')
  return {
    actions: target && deployStages.length ? [{ ...target, action: 'setImage', container: 'app' }] : [],
    queries: [],
    imageRepository: image,
    supportsArm: false,
    buildStages: ['检出并核对提交', '编译上传镜像'],
    scanStages: scans.has('check-code') ? ['代码分析'] : [],
    deployStages,
    skippedStages,
  }
}
