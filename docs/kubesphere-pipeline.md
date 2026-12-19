# KubeSphere 流水线接入与验证

在「服务」点「运行」，如果有 `EXPECTED_COMMIT`，可以填入审核过的完整提交号。假设你填的是版本甲，同事在排队时推了版本乙。下方模板会先取分支，发现拿到乙就停止，跳过扫描、构建和部署。留空时可能构建乙。

本文供流水线维护者核对。扩展从平台读定义、提交参数、查原运行。**线上模板、权限、执行节点和返回字段需由平台管理员逐项核实。** 示例只用于说明已有校验规则，离线测试使用模拟响应。日常操作见 [服务与一键预发布](../README.md#服务与一键预发布)。

## 接入前准备

1. 在隔离测试环境建普通流水线。将下表参数配置在 KubeSphere 的流水线参数中，确保 Jenkins 在任务启动时能从 `params` 和环境变量读到它们。接口应返回完整定义、运行时参数快照、实际脚本、运行号、各阶段结果和完整控制台日志。重复参数会被拒绝。
2. 用专用执行节点标签 `idt-isolated`，提供 Git、Docker、SonarScanner、kubectl 及常用 POSIX 命令。节点须隔离工作目录、Docker 服务和其他任务。为项目配置有效的 SonarQube 质量门禁、镜像仓库登录和唯一的仓库写入范围。示例假设根目录有受审查的 Dockerfile、扫描配置、目标 Deployment 和容器 `app`，并采用单一镜像清单。所有业务代码和构建工具都必须经过独立的信任审核。
3. 在 Jenkins 单独配置只读 Git 凭据 `idt-git-read`，限定可信源主机，启用主机校验。HTTPS 地址不要含用户名、口令、令牌、查询参数或片段。SSH 可用 `git@git.invalid:ai/api.git` 或 `ssh://git@git.invalid:2222/ai/api.git`，非默认端口必须与本机关联相符。使用该模板时限制原生运行参数来源，防止其他用户替换仓库地址后取得凭据。
4. 以 Jenkins 文件凭据分别绑定 `test-kubeconfig` 和 `pre-kubeconfig`，仅授权对应集群、命名空间和指定负载。上下文分别是 `learnking-test`、`learnking-pre`。两者都不得含生产访问权限。禁止在节点挂载默认集群凭据，并在平台限制流水线编辑、重放、凭据访问和分支写入。扩展无法检查凭据指向的真实服务器、控制其他入口或消除外部变更。
5. 使用下方完整脚本。替换 `IDT_IMAGE`、`IDT_NAMESPACE`、`IDT_DEPLOYMENT` 的单引号字面量。镜像末段等于流水线名，命名空间与服务目录相同，部署名要与目标匹配。测试与预生产使用相同命名空间和负载名。每个环境都要能单独定位到已存在的 Deployment 及其唯一标识（UID），并读到唯一的业务容器 `app`。示例中的 `.invalid` 地址仅供离线演示。保留脚本其余格式和语句，校验仅忽略首尾空白与换行符差异。检查项使用枚举 `True` 时，代码分析阶段的条件值也写 `True`。

| 参数 | 类型与示例默认值 | 用途 |
| --- | --- | --- |
| GITURL | string，`https://git.invalid/ai/api.git` | 安全仓库地址 |
| BRANCH | choice，依次为 `develop`、`release`、`feature/one` | 也可使用 string |
| EXPECTED_COMMIT | string，空字符串 | 跟随分支时留空。指定版本、合并后锁定和对应重试填 40 或 64 位小写十六进制完整提交号 |
| IDT_REQUEST_ID | string，空字符串，可选 | 每次新请求唯一的非机密 UUID。平台需原样回传 |
| INSTALLPRE | choice，`true`、`false` | 独立预生产开关，兼容旧枚举 `fale` 关闭值 |
| INSTALLTEST | boolean，`false` | 独立测试开关 |
| check-code | boolean，`true` | 代码分析，默认开启 |

```groovy
pipeline {
  agent { label 'idt-isolated' }
  options {
    skipDefaultCheckout(true)
    disableConcurrentBuilds()
  }
  environment {
    IDT_IMAGE = 'registry.invalid/ai/api-java'
    IDT_NAMESPACE = 'ai'
    IDT_DEPLOYMENT = 'api-java'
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
      when { environment name: 'check-code', value: 'true' }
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
            test "${#digest}" -eq 71
            printf '%s\\n' "$digest" | grep -Eq '^sha256:[a-f0-9]{64}$'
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
}
```

## 兼容性与限制

### 看本次是否真的锁定版本

| 面板情况 | 请求和结果 |
| --- | --- |
| 普通部署或生产打包选「跟随分支」 | 即使模板支持指定提交（`supportsPin: true`），这次仍按分支运行（`versionMode: branch`、`versionPinned: false`）。生产打包固定取 `release`，关闭部署 |
| 选「仅接受指定提交」 | 核实模板后显示本次已指定（`versionMode: pinned`、`versionPinned: true`）。`expectedCommit` 进入 `EXPECTED_COMMIT`。只接受分支本次检出的版本，分支已前移就停止。旧模板拒绝此方式 |
| 一键预发布，模板支持锁定 | 首次检查显示「合并后锁定」（`versionMode: afterMerge`、`versionPinned: false`）。核实远端合并结果后，才用最终提交号锁定。仅重试部署也要复查原目标提交 |
| 一键预发布，旧模板未声明锁版参数 | 先通过仓库、目标、镜像来源和权限检查。即使关闭二次确认，也要人工确认排队期间可能部署其他版本。重试再次确认。后台只保存预期提交用于事后比对，流水线按分支取代码。检出不符或缺证时保留待核验 |

模板声明支持锁定，参数类型、默认值、脚本、扫描条件或目标却不符时停止提交。检查后模板能力发生变化也要停止。旧模板事后比对时，部署可能已经生效。必须锁版的任务请先改用通过审核的固定模板。

### 旧版前端流水线

预生产 AI 教育版项目有两版前端脚本，使用 Buildah 构建镜像、Helm 更新服务。两版脚本都用流水线名指定镜像、发布名称、工作负载和容器，命名空间为 `anxun-ai`。预生产部署时，后台核对实际对象的唯一标识、Helm 管理标记、发布名称、命名空间、容器和镜像仓库。打包时只选 `release`，用参数表里的关闭值关闭 `INSTALLPRE`，例如旧枚举 `fale`。

两版脚本都在 `INSTALLTEST=true` 时发布测试，但参数表没有这个开关。后台会对照平台和 Jenkins 的参数表，检查最近一次运行是否使用同一脚本、没有收到额外的测试开关且跳过了测试阶段。任一项不符都会停止。

「测试关联」和「保存关联」各自只读最新一条运行及其阶段。如果提示运行尚未结束，等该次运行结束再点「测试关联」。这两个操作都不会启动流水线。「一键预发布」使用关联指定的目标分支，合并前和推送后仍会完整核对运行历史。翻页期间记录总数变化时，等列表稳定再重新检查。

普通运行保留 `BRANCH` 和 `INSTALLPRE` 的真实默认值。关闭唯一的部署开关时，仅构建所选分支。独立的「生产打包」操作仍固定使用 `release` 分支。两版脚本均没有单独的测试部署参数，也无法在构建前锁定提交。

**平台维护者仍需保证执行节点默认连接预生产集群，且没有额外注入测试开关。** 运行历史只能反映过去的执行情况。建议维护者将集群和各环境开关写入受控配置。

[已核实的模板](../src/kubesphere/mate/helmPipeline.ts)按完整内容识别。三个输入依次是 Jenkinsfile、`DOCKERFILE`、`DOCKERFILEARM`（缺少时用空字符串）。每个输入将 CRLF 换成 LF 并去除首尾空白，组成数组，经 `JSON.stringify` 和 UTF-8 编码后计算 SHA-256。脚本或构建文件变化时，先复核检出、检查、构建、推送、集群和各阶段条件，再更新对应的摘要。测试中只在隔离副本登记合成样本的摘要。

### 旧模板的部署命令

先查定义中的阶段条件，再核对每条命令。建议采用独立的声明式阶段，分别用 `when { environment name: 'INSTALLPRE', value: 'true' }` 和相应的 `INSTALLTEST` 条件。一键要求独立预生产开关。普通流程另识别部分固定预生产条件。历史曾跳过、名字像测试阶段、只写注释都无法证明本次会跳过。打包要能确定所有部署均关闭。

下面的命令取自离线样本，仅用于逐行对照。更新镜像与重启是两种独立动作。测试和预生产的部署阶段都要核对，包括本次跳过的阶段。

| 要核对的内容 | 样本和限制 |
| --- | --- |
| 构建和推送 | `sh 'docker build -t registry.invalid/ai/api-java:SNAPSHOT-$BUILD_NUMBER . && docker push registry.invalid/ai/api-java:SNAPSHOT-$BUILD_NUMBER'`。同一步直接构建和推送同一引用，镜像末段对应流水线名或代码仓库名 |
| 更新镜像 | `kubectl --context learnking-pre -n ai set image deployment/api-java app=registry.invalid/ai/api-java:SNAPSHOT-$BUILD_NUMBER`。只接受唯一的 `app` 赋值，镜像须对应构建推送引用。测试阶段改用 `learnking-test` |
| 仅重启 | `kubectl --context learnking-pre -n ai rollout restart deployment/api-java`。核对阶段起止、重启标记、新实例创建和就绪情况。即使实例都已重启，也无法据此认定指定提交上线 |
| 查询进度 | `kubectl --context learnking-pre -n ai rollout status deployment/api-java --timeout=60s`。只查进度，单独出现时缺少发布动作 |

- 每条命令都要明确命名空间和集群。可用匹配的 `--context`、可核实的 `--kubeconfig` 或覆盖步骤的指定文件凭据。拒绝覆盖服务器、未知参数、目标不符、重复写入和动态拼接。能解析命令选项只说明语法可识别。除上文两版已核实的前端模板外，Helm、`kubectl apply` 和 `kubectl patch` 缺少经过核实的目标绑定时会被拦截。
- 快捷部署只接受一个实际写入动作，目标为已关联的 Deployment。按实际集群、命名空间、种类和名称检查占用，单独核对 UID 防止同名重建。测试目标从测试集群核实。发布前核对容器列表，缺失、重名或对象删除中均停止。
- 不同项目即使构建号相同，也可能推送到同一标签。例如两条流水线都用 `SNAPSHOT-$BUILD_NUMBER`。本机按镜像地址和标签可能重叠的范围检查冲突，打包同样检查。请在平台划分唯一写入范围，跨设备、跨流水线共用目标时另做互斥和版本复核。`disableConcurrentBuilds()` 只限制当前流水线。

### 扫描和 ARM 架构

1. 在流水线 `metadata.annotations` 用 `idt.kubesphere.io/required-checks` 指定强制检查，值为 `check-code`、`semgrep-check` 或逗号分隔的两项。未指定的可选项沿用参数定义，显式值按布尔、文本或可选枚举转换。强制项缺失、无法开启、被关掉时阻止提交。
2. 固定模板只用 `check-code`。旧模板强制扫描要在构建和部署之前执行对应命令，如 `sonar-scanner -Dsonar.qualitygate.wait=true` 或 `semgrep scan --error`。仅打印文字、生成报告或忽略失败均不满足要求。平台还需独立保护规则、注解和结果。
3. 固定模板没有 ARM 构建动作，单加 `DOCKERARM` 参数也无法开启。旧模板要用该开关控制实际构建与推送，例如 `docker buildx build --platform linux/arm64 -t registry.invalid/ai/api-java:arm-$BUILD_NUMBER --push .`。标签须与主镜像分开。
4. **阶段完成只说明流水线走过这一步。** 强制扫描还需要与原运行 UID、编号、实际检出提交绑定的逐项通过结果。ARM 还要有对应镜像地址、推送摘要和 `linux/arm64` 架构证据。当前读取路径未取得这两类独立证据。要求其中任一项时，即使阶段成功也保留待核验，无法据此交接成功包。请到平台核对，保留强制检查。

### 从回执核对结果

后台直连 `/oauth/userinfo` 读取非空 `sub`。如果 3.x 控制台返回网页，后台将其中的账号和最近登录时间与用户详情、控制台首页交叉核对，要求用户启用且有唯一标识。两种方式均需核实目录归属和会话，再核对流水线或项目、企业空间角色的运行授权。查历史包凭相应读取权限。网页按钮、一次查询成功、缓存或周期性登录检查都无法授予发布权限。

- **回执丢失**时，只按唯一请求编号和匹配的时间、项目、配置、参数找回。未回传编号时在「运行中心」核对原运行资源名。运行身份、编号或状态冲突时暂停，切勿重复提交。
- **更新镜像**时，核对原运行的脚本、参数、阶段、实际检出和推送回执。固定模板应有 `IDT-CHECKOUT <分支> <完整提交>`，以及对应构建号的镜像清单摘要。摘要用来标识内容。逐个核对目标对象管理的实例，业务容器的运行摘要应与回执一致。辅助容器更新、可变标签或不完整分页均不足以判定成功。
- **只打包**时，核实 `release` 的检出提交、检查和构建阶段、部署跳过及镜像推送摘要。历史日志只说明当时的推送。复用或交接前重读原运行，生产实际版本另查[只读实例](kubesphere-repair-plan.md#核验和交接生产包)。

## 验收

按[离线验证](kubesphere-repair-plan.md#离线验证)准备副本，运行 `node --test tests/ks-policy.test.js tests/ks-template-targets.test.js tests/ks-target.test.js tests/ks-plan.test.js`。其中 `ks-policy.test.js` 逐字比对上面的完整模板。测试使用模拟网络和日志样本，未启动 Jenkins 或容器。

平台验收须另获授权，在隔离项目核实节点、凭据和真实响应。分别记录按分支、指定提交、排队后分支变化、扫描拒绝、撤权、丢回执、测试部署、仅重启和只打包的结果。核对失败时后续阶段是否跳过，运行和实例证据缺失时是否保持待核验。
