import { history } from '@umijs/max';
import { Button, Card, Result } from 'antd';
import React from 'react';

const Exception404: React.FC = () => (
  <Card variant="borderless">
    <Result
      status="404"
      title="404"
      subTitle="页面不存在。可能是链接过期，或这个页面已被移除。"
      extra={<Button type="primary" onClick={() => history.push('/overview')}>回到总览</Button>}
    />
  </Card>
);

export default Exception404;
