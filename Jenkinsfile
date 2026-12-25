pipeline {
    agent { label 'cashflow-agent' }

    options {
        disableConcurrentBuilds()
        timeout(time: 30, unit: 'MINUTES')
    }

    stages {
        stage('Install Node dependencies') {
            steps {
                sh 'npm ci'
            }
        }

        stage('Build and Node tests') {
            steps {
                sh 'npm test'
            }
        }

        stage('Robot acceptance tests') {
            steps {
                sh '''
                    set -eu
                    python3 -m venv .venv-robot
                    .venv-robot/bin/python -m pip install -r robot/requirements.txt
                    .venv-robot/bin/python -m robot \
                        --outputdir ".robot-results/build-${BUILD_NUMBER}" robot
                '''
            }
            post {
                always {
                    archiveArtifacts artifacts: ".robot-results/build-${env.BUILD_NUMBER}/*",
                        allowEmptyArchive: true
                }
            }
        }
    }
}
